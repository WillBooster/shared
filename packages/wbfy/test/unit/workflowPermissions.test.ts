import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { YAML } from 'bun';
import { z } from 'zod';

import { generateWorkflows } from '../../src/generators/workflow.js';
import { withTempWorkflowsRepo } from '../helpers/callerWorkflow.js';
import { createConfig } from '../helpers/testConfig.js';

const workflowSchema = z.object({
  permissions: z.record(z.string(), z.string()).optional(),
  jobs: z.record(
    z.string(),
    z
      .object({
        permissions: z.record(z.string(), z.string()).optional(),
        'runs-on': z.string().optional(),
        steps: z.array(z.object({ run: z.string() })).optional(),
      })
      .passthrough()
  ),
});
const siblingJobSchema = z.strictObject({
  'runs-on': z.literal('ubuntu-latest'),
  steps: z.tuple([z.strictObject({ run: z.literal('echo preserved') })]),
});

test('preserves an inline test workflow instead of adding a reusable call to its job', async () => {
  await withTempWorkflowsRepo('wbfy-inline-test-', async (dirPath, workflowsPath) => {
    const filePath = path.join(workflowsPath, 'test.yml');
    const workflow = `name: Test\non:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo test\n`;
    fs.writeFileSync(filePath, workflow);

    await generateWorkflows(createConfig({ dirPath, isRoot: true }));

    expect(fs.readFileSync(filePath, 'utf8')).toBe(workflow);
  });
});

test('generated callers scope permissions without changing preserved sibling jobs', async () => {
  await withTempWorkflowsRepo('wbfy-workflow-permissions-', async (dirPath, workflowsPath) => {
    fs.writeFileSync(path.join(dirPath, 'package.json'), JSON.stringify({ name: 'example' }));
    for (const workflowName of ['test-rust', 'semantic-pr']) {
      fs.writeFileSync(
        path.join(workflowsPath, `${workflowName}.yml`),
        `jobs:\n  ${workflowName}:\n    permissions:\n      contents: write\n    uses: WillBooster/reusable-workflows/.github/workflows/${workflowName}.yml@main\n  sibling:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo preserved\n`
      );
    }
    fs.writeFileSync(
      path.join(workflowsPath, 'custom.yml'),
      `jobs:\n  rust:\n    permissions:\n      contents: write\n    uses: WillBooster/reusable-workflows/.github/workflows/test-rust.yml@main\n  pr:\n    permissions:\n      contents: write\n    uses: WillBooster/reusable-workflows/.github/workflows/semantic-pr.yml@main\n`
    );

    await generateWorkflows(createConfig({ dirPath, isRoot: true, cargoTomlDirPaths: ['native'] }));

    expect(readPermissions(workflowsPath, 'test-rust.yml')).toEqual({
      actions: 'read',
      contents: 'read',
    });
    expect(readPermissions(workflowsPath, 'semantic-pr.yml')).toEqual({ 'pull-requests': 'read' });
    const customWorkflow = readWorkflow(workflowsPath, 'custom.yml');
    expect(customWorkflow.jobs.rust?.permissions).toEqual({ actions: 'read', contents: 'read' });
    expect(customWorkflow.jobs.pr?.permissions).toEqual({ 'pull-requests': 'read' });
  });
});

test('lets the semantic PR check of a private repository read its files', async () => {
  await withTempWorkflowsRepo('wbfy-private-semantic-pr-', async (dirPath, workflowsPath) => {
    await generateWorkflows(createConfig({ dirPath, isPublicRepo: false, isRoot: true }));

    expect(readWorkflow(workflowsPath, 'semantic-pr.yml').jobs['semantic-pr']?.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
  });
});

function readPermissions(workflowsPath: string, fileName: string): Record<string, string> | undefined {
  const workflow = readWorkflow(workflowsPath, fileName);
  expect(workflow.permissions).toBeUndefined();
  expect(siblingJobSchema.parse(workflow.jobs.sibling)).toEqual({
    'runs-on': 'ubuntu-latest',
    steps: [{ run: 'echo preserved' }],
  });
  const callerName = fileName.slice(0, -'.yml'.length);
  return workflow.jobs[callerName]?.permissions;
}

function readWorkflow(workflowsPath: string, fileName: string): z.infer<typeof workflowSchema> {
  return workflowSchema.parse(YAML.parse(fs.readFileSync(path.join(workflowsPath, fileName), 'utf8')));
}
