import fs from 'node:fs';
import path from 'node:path';

import { stringify, type XmlElement, type XmlNode } from '@willbooster/xml';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { extensions } from '../utils/extensions.js';
import { fsUtil } from '../utils/fsUtil.js';
import { doesContainJava } from '../utils/packageCapabilities.js';

// Keep package-manager shims in the File Watcher program field so node does not
// parse wrapper scripts passed through arguments.
const prettierProgram = '$ProjectFileDir$/node_modules/.bin/prettier';

export async function generateIdeaSettings(config: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('generateIdeaSettings', async () => {
    const dirPath = path.resolve(config.dirPath, '.idea');
    if (fs.existsSync(dirPath)) {
      const filePath = path.resolve(dirPath, 'watcherTasks.xml');
      await runWithConcurrencyLimit(() => fsUtil.generateFile(filePath, getWatcherTasksContent(config)));
    }
  });
}

function getWatcherTasksContent(config: PackageConfig): string {
  const tasks = [
    {
      args: 'fmt --no-script --no-config --no-error-on-unmatched-pattern --',
      extensions: extensions.bunFmt,
      name: 'Bun fmt',
      program: 'bun',
    },
    ...(doesContainJava(config)
      ? [{ args: '--cache --write', extensions: extensions.prettierOnly, name: 'Prettier', program: prettierProgram }]
      : []),
  ];
  const taskOptions = tasks.flatMap((task) =>
    task.extensions.map((ext) => createTaskOptions(task.program, task.args, task.name, ext))
  );

  const component = element('component', { name: 'ProjectTasksOptions' }, taskOptions);
  const project = element('project', { version: '4' }, [component]);
  indent(project, '');
  return stringify({
    type: 'document',
    // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- XML uses the registered encoding name UTF-8.
    declaration: { version: '1.0', encoding: 'UTF-8' },
    children: [{ type: 'text', value: '\n' }, project, { type: 'text', value: '\n' }],
  });
}

function createTaskOptions(runner: string, args: string, name: string, extension: string): XmlElement {
  return element('TaskOptions', { isEnabled: 'true' }, [
    option('arguments', `${args} $FilePathRelativeToProjectRoot$`),
    option('checkSyntaxErrors', 'false'),
    element('option', { name: 'description' }),
    option('exitCodeBehavior', 'ERROR'),
    option('fileExtension', extension),
    option('immediateSync', 'false'),
    option('name', `${name} (.${extension})`),
    option('output', '$FilePathRelativeToProjectRoot$'),
    element('option', { name: 'outputFilters' }, [element('array')]),
    option('outputFromStdout', 'false'),
    option('program', runner),
    option('runOnExternalChanges', 'false'),
    option('scopeName', 'Project Files'),
    option('trackOnlyRoot', 'false'),
    option('workingDir', '$ProjectFileDir$'),
    element('envs'),
  ]);
}

function option(name: string, value: string): XmlElement {
  return element('option', { name, value });
}

function element(name: string, attributes: Record<string, string> = {}, children: XmlElement[] = []): XmlElement {
  return { type: 'element', name, attributes, children };
}

function indent(parent: XmlElement, prefix: string): void {
  if (parent.children.length === 0) return;
  const children: XmlNode[] = [];
  for (const child of parent.children) {
    if (child.type === 'element') indent(child, prefix + '  ');
    children.push({ type: 'text', value: `\n${prefix}  ` }, child);
  }
  children.push({ type: 'text', value: `\n${prefix}` });
  parent.children = children;
}
