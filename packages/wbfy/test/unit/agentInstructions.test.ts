import { expect, test } from 'bun:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { generateAgentInstructions, wouldAgentsMdChange } from '../../src/generators/agents.js';
import { getPackageConfig } from '../../src/packageConfig.js';
import { readProjectDirection } from '../../src/projectDirection.js';
import { fsUtil } from '../../src/utils/fsUtil.js';
import { createConfig } from '../helpers/testConfig.js';

test('uses the repository directory name before the first package.json is generated', async () => {
  const tempRootPath = path.join(process.cwd(), '.tmp');
  await fs.promises.mkdir(tempRootPath, { recursive: true });
  const dirPath = await fs.promises.mkdtemp(path.join(tempRootPath, 'docs-only-project-'));

  try {
    fsUtil.setRootDirPath(dirPath);
    await fs.promises.writeFile(path.join(dirPath, 'CLAUDE.md'), 'old');
    await fs.promises.writeFile(path.join(dirPath, 'GEMINI.md'), 'old');
    await fs.promises.mkdir(path.join(dirPath, '.cursor/rules'), { recursive: true });
    await fs.promises.writeFile(path.join(dirPath, '.cursor/rules/general.mdc'), 'old');
    const config = createConfig({ dirPath, isRoot: true, doesContainPackageJson: false, packageJson: {} });
    await generateAgentInstructions(config, [config]);

    const content = await fs.promises.readFile(path.join(dirPath, 'AGENTS.md'), 'utf8');
    expect(content).toContain(`- Name: \`${path.basename(dirPath)}\``);
    expect(content).not.toContain('- Name: `unknown`');
    expect(fs.existsSync(path.join(dirPath, 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(dirPath, 'GEMINI.md'))).toBe(false);
    expect(fs.existsSync(path.join(dirPath, '.cursor/rules/general.mdc'))).toBe(false);
  } finally {
    fsUtil.setRootDirPath(undefined);
    await fs.promises.rm(dirPath, { force: true, recursive: true });
  }
});

test('lists the purpose and goals of the README front matter under Project Information and points to its other lists', async () => {
  const content = await generateAgentsMdFromReadme(`---
milestones:
  - 10,000 users
purpose: >
  Anyone can learn English
  in a short time.
goals:
  - Learners finish a lesson in five minutes
  - Lessons adapt to each learner
nonGoals:
  - Teaching other languages
---

# example
`);

  expect(content).toContain(
    `- Package Manager: bun
- Purpose: Anyone can learn English in a short time.
- Goals (an earlier goal outweighs a later one when choosing between alternatives; goals never widen what a task requests):
  - Learners finish a lesson in five minutes
  - Lessons adapt to each learner
- The front matter of \`README.md\` also lists non-goals and milestones: read them before deciding what is in scope and before writing about what the project does or has achieved. Milestones are not yet reached: never present one as an existing feature or an achieved result (e.g., in announcements), and implement one only when a task requests it.
- This codebase is yours: how it's built is your call, and you'll keep building on it; what it's for is set by the Project Information above and the requester.

## General Instructions`
  );
  expect(content).not.toMatch(/### Product|- Products:/u);
});

test('renders one subsection per product of the README front matter', async () => {
  const content = await generateAgentsMdFromReadme(`---
products:
  alpha-cli:
    purpose: Developers run checks from a terminal.
    goals:
      - A check finishes in a second
    nonGoals:
      - A graphical interface
  beta-service:
    goals:
      - Teams see every result in one place
    milestones:
      - Results stream live
  gamma-empty:
---
`);

  expect(content).toContain(
    `- Package Manager: bun
- Products: this repository ships the products in the subsections below, each with its own direction; for a task that concerns a product, follow its subsection.
- This codebase is yours: how it's built is your call, and you'll keep building on it; what it's for is set by the Project Information in this section, its product subsections included, and the requester.

### Product \`alpha-cli\`

- Purpose: Developers run checks from a terminal.
- Goals (an earlier goal outweighs a later one when choosing between alternatives; goals never widen what a task requests):
  - A check finishes in a second
- The front matter of \`README.md\` also lists this product's non-goals: read them before deciding what is in scope and before writing about what the product does or has achieved.

### Product \`beta-service\`

- Goals (an earlier goal outweighs a later one when choosing between alternatives; goals never widen what a task requests):
  - Teams see every result in one place
- The front matter of \`README.md\` also lists this product's milestones: read them before deciding what is in scope and before writing about what the product does or has achieved. Milestones are not yet reached: never present one as an existing feature or an achieved result (e.g., in announcements), and implement one only when a task requests it.

## General Instructions`
  );
  expect(content).not.toContain('gamma-empty');
  expect(content).toContain(
    "`products` maps each product's name to these keys for that product alone, with the same limits."
  );
  expect(content).toContain('yourself by the Project Information above and the request,');
});

test('renders the repository-wide direction above the products and ranks its goals first', async () => {
  const content = await generateAgentsMdFromReadme(`---
purpose: Teams ship code they trust.
goals:
  - Nothing broken reaches users
products:
  alpha-cli:
    goals:
      - A check finishes in a second
---
`);

  expect(content).toContain(
    `- Purpose: Teams ship code they trust.
- Goals (an earlier goal outweighs a later one when choosing between alternatives; goals never widen what a task requests):
  - Nothing broken reaches users
- Products: this repository ships the products in the subsections below, each with its own direction; for a task that concerns a product, follow its subsection, together with the direction above, which applies to the whole repository and whose goals outweigh the product's.
- This codebase is yours:`
  );
  expect(content).toContain('### Product `alpha-cli`\n\n- Goals (');
});

test('reads products from the README front matter like the repository-wide keys', async () => {
  expect(
    await readDirectionFromReadme(`---
products:
  alpha-cli:
    purpose: "  Run checks.  "
    goals:
      - Fast
      - " "
      -
    nonGoals: []
---
`)
  ).toEqual({ products: { 'alpha-cli': { purpose: 'Run checks.', goals: ['Fast'], nonGoals: [] } } });
});

test.each([
  ['an unknown key in a product', '---\nproducts:\n  alpha-cli:\n    goal: [Fast]\n---\n'],
  ['a product goal list that is text', '---\nproducts:\n  alpha-cli:\n    goals: Fast\n---\n'],
  ['products that are a list', '---\nproducts:\n  - alpha-cli\n---\n'],
  ['a product name with a backtick', '---\nproducts:\n  "alpha`cli":\n    purpose: Run checks.\n---\n'],
  ['a product name with a newline', '---\nproducts:\n  "alpha\\ncli":\n    purpose: Run checks.\n---\n'],
  ['a blank product name', '---\nproducts:\n  " ":\n    purpose: Run checks.\n---\n'],
])('rejects README front matter with %s', async (_name, readme) => {
  await expect(readDirectionFromReadme(readme)).rejects.toThrow('The front matter of README.md is invalid');
});

async function generateAgentsMdFromReadme(readme: string): Promise<string> {
  return withReadme(readme, async (dirPath) => {
    const config = await getPackageConfig(dirPath, { isRoot: true });
    assert.ok(config);
    await generateAgentInstructions(config, [config]);
    return fs.promises.readFile(path.join(dirPath, 'AGENTS.md'), 'utf8');
  });
}

function readDirectionFromReadme(readme: string): ReturnType<typeof readProjectDirection> {
  return withReadme(readme, readProjectDirection);
}

async function withReadme<T>(readme: string, run: (dirPath: string) => Promise<T>): Promise<T> {
  const tempRootPath = path.join(process.cwd(), '.tmp');
  await fs.promises.mkdir(tempRootPath, { recursive: true });
  const dirPath = await fs.promises.mkdtemp(path.join(tempRootPath, 'product-direction-'));
  try {
    fsUtil.setRootDirPath(dirPath);
    await fs.promises.writeFile(path.join(dirPath, 'package.json'), '{ "name": "example" }');
    await fs.promises.writeFile(path.join(dirPath, 'README.md'), readme);
    return await run(dirPath);
  } finally {
    fsUtil.setRootDirPath(undefined);
    await fs.promises.rm(dirPath, { force: true, recursive: true });
  }
}

const generatedReadme = '---\npurpose: Help teams\ngoals:\n  - Be fast\n---\n\n# Example\n';
const generatedExtra = '- Rule A.\n- Rule B.\n';
const reformattedReadme = '---\npurpose: AI エージェントが迷わず  __開発__ できるようにする\n---\n\n# Example\n';
const reformattedExtra = 'Deploy only from main.\n';

type AgentsMdSources = [readme: string, agentsExtra: string];

const agentsMdEdits: [name: string, generated: AgentsMdSources, edited: AgentsMdSources, isChanged: boolean][] = [
  ['nothing', [generatedReadme, generatedExtra], [generatedReadme, generatedExtra], false],
  [
    'nothing, with texts that cleanup rewrites',
    [reformattedReadme, reformattedExtra],
    [reformattedReadme, reformattedExtra],
    false,
  ],
  ['only the README body', [generatedReadme, generatedExtra], [`${generatedReadme}\nMore.\n`, generatedExtra], false],
  [
    'the purpose',
    [generatedReadme, generatedExtra],
    [generatedReadme.replace('teams', 'students'), generatedExtra],
    true,
  ],
  ['the front matter, by deleting it', [generatedReadme, generatedExtra], ['# Example\n', generatedExtra], true],
  ['the first rule, by deleting it', [generatedReadme, generatedExtra], [generatedReadme, '- Rule B.\n'], true],
  [
    'a rule beside texts that cleanup rewrites',
    [reformattedReadme, reformattedExtra],
    [reformattedReadme, 'Deploy only from release.\n'],
    true,
  ],
];

test.each(agentsMdEdits)(
  'tells whether a run would change AGENTS.md after an edit to %s',
  async (_name, generatedSources, editedSources, expected) => {
    // Outside this repository and in one of its own, or cleanup finds no files to rewrite.
    const dirPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'regenerated-agents-md-'));

    try {
      fsUtil.setRootDirPath(dirPath);
      expect(await Bun.spawn(['git', 'init', '--quiet'], { cwd: dirPath }).exited).toBe(0);
      const wbPath = path.resolve(import.meta.dir, '../../../wb/src/index.ts');
      const packageJson = { name: 'example', scripts: { cleanup: `bun ${wbPath} lint --fix --format` } };
      await fs.promises.writeFile(path.join(dirPath, 'package.json'), JSON.stringify(packageJson));
      const config = createConfig({ dirPath, isRoot: true, packageJson });
      await writeSources(dirPath, generatedSources);
      await generateAgentInstructions(config, [config]);
      expect(await Bun.spawn(['bun', 'cleanup'], { cwd: dirPath, stdout: 'ignore' }).exited).toBe(0);

      await writeSources(dirPath, editedSources);
      const agentsMdPath = path.join(dirPath, 'AGENTS.md');
      const contentBeforeCheck = await fs.promises.readFile(agentsMdPath, 'utf8');
      expect(await wouldAgentsMdChange(config, [config])).toBe(expected);
      expect(await fs.promises.readFile(agentsMdPath, 'utf8')).toBe(contentBeforeCheck);
    } finally {
      fsUtil.setRootDirPath(undefined);
      await fs.promises.rm(dirPath, { force: true, recursive: true });
    }
  },
  60_000
);

async function writeSources(dirPath: string, [readme, agentsExtra]: AgentsMdSources): Promise<void> {
  await fs.promises.writeFile(path.join(dirPath, 'README.md'), readme);
  await fs.promises.writeFile(path.join(dirPath, 'AGENTS_EXTRA.md'), agentsExtra);
}

test.each([
  ['nothing', '---\n---\n'],
  ['only a comment', '---\n# TODO\n---\n'],
  ['an empty mapping', '---\n{}\n---\n'],
  ['keys without values', '---\npurpose:\ngoals: []\nmilestones:\n---\n'],
  ['blank values', '---\npurpose: ""\ngoals:\n  - " "\n  -\n---\n'],
  ['products that state nothing', '---\nproducts:\n  alpha-cli:\n    goals: []\n  beta-service:\n---\n'],
])('lists no project direction when the README front matter holds %s', async (_name, readme) => {
  const content = await generateAgentsMdFromReadme(readme);

  expect(content).toContain('- Package Manager: bun\n- This codebase is yours');
  expect(content).not.toContain('Goals (');
});

test.each([
  ['an unknown key in wbfy.json', 'wbfy.json', '{ "typo": {} }', 'wbfy.json is invalid'],
  ['broken JSON in wbfy.json', 'wbfy.json', '{ "typos": ', 'wbfy.json is invalid'],
  [
    'an unknown front matter key',
    'README.md',
    '---\ngoal:\n  - Be fast\n---\n',
    'front matter of README.md is invalid',
  ],
  ['a goal list that is text', 'README.md', '---\ngoals: Be fast\n---\n', 'front matter of README.md is invalid'],
  ['broken front matter', 'README.md', '---\npurpose: Be fast: always\n---\n', 'front matter of README.md is invalid'],
])(
  'stops before changing anything when the repository has %s',
  async (_name, fileName, content, expectedError) => {
    const tempRootPath = path.join(process.cwd(), '.tmp');
    await fs.promises.mkdir(tempRootPath, { recursive: true });
    const dirPath = await fs.promises.mkdtemp(path.join(tempRootPath, 'invalid-project-input-'));

    try {
      await fs.promises.writeFile(path.join(dirPath, 'package.json'), '{ "name": "example" }');
      await fs.promises.writeFile(path.join(dirPath, fileName), content);
      const spawned = Bun.spawn(['bun', path.join(import.meta.dir, '../../src/index.ts'), dirPath], {
        stderr: 'pipe',
        stdout: 'pipe',
      });
      const [exitCode, stderr] = await Promise.all([spawned.exited, new Response(spawned.stderr).text()]);

      expect(exitCode).not.toBe(0);
      expect(stderr).toContain(expectedError);
      expect(fs.existsSync(path.join(dirPath, 'AGENTS.md'))).toBe(false);
    } finally {
      await fs.promises.rm(dirPath, { force: true, recursive: true });
    }
  },
  60_000
);
