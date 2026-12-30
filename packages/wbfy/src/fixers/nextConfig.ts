import fs from 'node:fs';
import path from 'node:path';

import * as ast from 'typescript/ast';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import {
  applyTextEdits,
  findProperty,
  insertPropertiesEdit,
  removePropertyEdit,
  type TextEdit,
} from '../utils/objectLiteralEdit.js';
import { parseSourceFile } from '../utils/typescriptApi.js';

// Settings every WillBooster Next.js project should carry. `name` is the top-level
// property key used to detect whether the setting already exists; `text` is inserted
// verbatim (a whole `key: value` pair) when the key is missing.
const managedProperties: readonly { name: string; text: string }[] = [
  { name: 'reactStrictMode', text: 'reactStrictMode: true' },
  { name: 'typescript', text: 'typescript: { ignoreBuildErrors: true }' },
];
const reactCompilerProperty = { name: 'reactCompiler', text: 'reactCompiler: true' };

// code-gauge-allow functionCognitiveComplexity -- Keep the edits for both compiler locations in one atomic plan.
export async function fixNextConfigJson(config: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('fixNextConfigJson', async () => {
    const filePath = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs']
      .map((ext) => path.resolve(config.dirPath, `next.config.${ext}`))
      .find((p) => fs.existsSync(p));
    if (!filePath) return;

    const extracted = await getNextConfigObjectLiteral(filePath);
    if (!extracted) {
      console.warn(
        `Skipped updating ${filePath} because wbfy found no config object to edit; export an object literal, a phase function whose body is one or a single \`return\` of one, or a variable holding either, or annotate the config variable with \`NextConfig\`.`
      );
      return;
    }
    const { source, objectLiteral } = extracted;

    // vinext ignores `reactCompiler`; fixers/viteConfig.ts enables the compiler in vite.config.ts instead.
    const removedProperty =
      config.depending.vinext || config.depending.blitz
        ? findProperty(objectLiteral, reactCompilerProperty.name, source)
        : undefined;
    const propertyTexts = (
      config.depending.vinext || config.depending.blitz
        ? managedProperties
        : [reactCompilerProperty, ...managedProperties]
    )
      .filter((property) => !findProperty(objectLiteral, property.name, source))
      .map((property) => property.text);
    const needsBlitzCompiler = config.depending.blitz && !config.depending.vinext;
    const experimental = needsBlitzCompiler ? getBlitzExperimentalProperty(objectLiteral, source) : undefined;
    const compilerText =
      removedProperty && ast.isPropertyAssignment(removedProperty)
        ? `reactCompiler: ${removedProperty.initializer.getText(source)}`
        : reactCompilerProperty.text;
    if (needsBlitzCompiler && !experimental) {
      propertyTexts.push(`experimental: { ${compilerText} }`);
    }
    const edits = [
      ...(removedProperty ? [removePropertyEdit(source, removedProperty)] : []),
      ...(propertyTexts.length > 0
        ? [insertPropertiesEdit(source, objectLiteral, propertyTexts, removedProperty)]
        : []),
    ];
    // Blitz is pinned to Next.js 15, where the React compiler is experimental.
    // Emitting the Next.js 16 top-level option leaves the compiler disabled.
    const compilerEdit = needsBlitzCompiler ? getBlitzCompilerEdit(source, experimental, compilerText) : undefined;
    if (compilerEdit) edits.push(compilerEdit);
    if (edits.length === 0) return;

    const newContent = applyTextEdits(source.text, edits);
    await runWithConcurrencyLimit(() => fsUtil.generateFile(filePath, newContent));
  });
}

function getBlitzExperimentalProperty(
  objectLiteral: ast.ObjectLiteralExpression,
  source: ast.SourceFile
): ast.ObjectLiteralElementLike | undefined {
  const experimental = findProperty(objectLiteral, 'experimental', source);
  const lastSpread = objectLiteral.properties.findLastIndex(ast.isSpreadAssignment);
  const experimentalIndex = experimental ? objectLiteral.properties.indexOf(experimental) : -1;
  // An inserted experimental object must not discard settings inherited through a spread.
  if (lastSpread !== -1 && experimentalIndex <= lastSpread) {
    throw new Error('Blitz next.config with spreads must declare experimental after the final spread');
  }
  return experimental;
}

function getBlitzCompilerEdit(
  source: ast.SourceFile,
  experimental: ast.ObjectLiteralElementLike | undefined,
  compilerText: string
): TextEdit | undefined {
  if (!experimental) return undefined;
  if (!ast.isPropertyAssignment(experimental) || !ast.isObjectLiteralExpression(experimental.initializer)) {
    throw new Error('Blitz next.config experimental must be an object literal');
  }
  if (findProperty(experimental.initializer, 'reactCompiler', source)) return undefined;
  return insertPropertiesEdit(source, experimental.initializer, [compilerText]);
}

async function getNextConfigObjectLiteral(
  filePath: string
): Promise<{ source: ast.SourceFile; objectLiteral: ast.ObjectLiteralExpression } | undefined> {
  const source = await parseSourceFile(filePath);
  if (!source) return undefined;

  // The WillBooster standard declares the config as `const nextConfig: NextConfig = { ... }` and
  // exports it (possibly wrapped, e.g. `withSentryConfig(...)`), so the object literal is rarely
  // the direct operand of `export default`/`module.exports`. Collect every candidate and pick the
  // most authoritative one below.
  let directObjectLiteral: ast.ObjectLiteralExpression | undefined;
  let exportedIdentifier: string | undefined;
  const variableObjectLiterals = new Map<string, ast.ObjectLiteralExpression>();
  const typedConfigObjectLiterals: ast.ObjectLiteralExpression[] = [];

  const recordExport = (expression: ast.Expression): void => {
    const objectLiteral = unwrapObjectLiteral(expression);
    if (objectLiteral) {
      directObjectLiteral ??= objectLiteral;
    } else if (ast.isIdentifier(expression)) {
      exportedIdentifier ??= expression.getText(source);
    }
  };
  const visit = (node: ast.Node): void => {
    if (ast.isFunctionDeclaration(node) && isDefaultExport(node)) {
      directObjectLiteral ??= getReturnedObjectLiteral(node);
    } else if (ast.isExportAssignment(node)) {
      recordExport(node.expression);
    } else if (
      ast.isBinaryExpression(node) &&
      node.operatorToken.kind === ast.SyntaxKind.EqualsToken &&
      node.left.getText(source) === 'module.exports'
    ) {
      recordExport(node.right);
    } else if (ast.isVariableDeclaration(node) && node.initializer) {
      const objectLiteral = unwrapObjectLiteral(node.initializer);
      if (objectLiteral && ast.isIdentifier(node.name)) {
        variableObjectLiterals.set(node.name.getText(source), objectLiteral);
        // The `: NextConfig` annotation wbfy writes marks the canonical config object (accepting
        // qualified names such as `import('next').NextConfig`). A phase function counts only as the
        // export itself, so a typed helper function never stands in for a wrapped export.
        const annotationType = node.type?.getText(source);
        const isPlainObject = ast.isObjectLiteralExpression(unwrapExpression(node.initializer));
        if (isPlainObject && annotationType !== undefined && isNextConfigType(annotationType)) {
          typedConfigObjectLiterals.push(objectLiteral);
        }
      }
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);

  const exportedObjectLiteral =
    directObjectLiteral ?? (exportedIdentifier ? variableObjectLiterals.get(exportedIdentifier) : undefined);
  // The exported object is the config whenever it resolves; a typed object stands in for a wrapped
  // export such as `withSentryConfig(nextConfig)`.
  const objectLiteral =
    exportedObjectLiteral ?? typedConfigObjectLiterals[0] ?? variableObjectLiterals.get('nextConfig');
  return objectLiteral ? { source, objectLiteral } : undefined;
}

/** Returns the object literal that `node` is, or that a phase function `node` returns (`(phase) => ({ ... })`). */
function unwrapObjectLiteral(node: ast.Expression): ast.ObjectLiteralExpression | undefined {
  const current = unwrapExpression(node);
  if (ast.isObjectLiteralExpression(current)) return current;
  if (ast.isArrowFunction(current) || ast.isFunctionExpression(current)) return getReturnedObjectLiteral(current);
  return undefined;
}

function getReturnedObjectLiteral(
  fn: ast.ArrowFunction | ast.FunctionExpression | ast.FunctionDeclaration
): ast.ObjectLiteralExpression | undefined {
  const { body } = fn;
  const [statement, ...rest] = body && ast.isBlock(body) ? body.statements : [];
  const returned =
    body && !ast.isBlock(body)
      ? body
      : rest.length === 0 && statement && ast.isReturnStatement(statement)
        ? statement.expression
        : undefined;
  const expression = returned && unwrapExpression(returned);
  return expression && ast.isObjectLiteralExpression(expression) ? expression : undefined;
}

function isDefaultExport(node: ast.FunctionDeclaration): boolean {
  const modifiers = node.modifiers ?? [];
  return (
    modifiers.some((m) => m.kind === ast.SyntaxKind.ExportKeyword) &&
    modifiers.some((m) => m.kind === ast.SyntaxKind.DefaultKeyword)
  );
}

/** Looks through parentheses and type assertions such as `{ ... } satisfies NextConfig`. */
function unwrapExpression(node: ast.Expression): ast.Expression {
  let current = node;
  while (ast.isParenthesizedExpression(current) || ast.isSatisfiesExpression(current) || ast.isAsExpression(current)) {
    current = current.expression;
  }
  return current;
}

// Match both the bare `NextConfig` and qualified forms like `import('next').NextConfig`.
function isNextConfigType(typeText: string): boolean {
  return typeText === 'NextConfig' || typeText.endsWith('.NextConfig');
}
