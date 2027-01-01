import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { YAML } from 'bun';

import { generateWorkflows } from '../../src/generators/workflow.js';
import { readCallerJob, withTempWorkflowsRepo } from '../helpers/callerWorkflow.js';
import { createConfig } from '../helpers/testConfig.js';

// VERDACCIO_TOKEN flows into a reusable-workflow caller only when the repository actually
// resolves @willbooster-private/* packages; TAKUMI_GUARD_TOKEN is passed unconditionally
// (an unset secret expands to '' and the callee treats that as "feature off").

test('omits VERDACCIO_TOKEN and even removes an existing pass-through when no private package is used', async () => {
  await withTempWorkflowsRepo('wbfy-verdaccio-injection-', async (dirPath, workflowsPath) => {
    fs.writeFileSync(path.join(dirPath, 'package.json'), JSON.stringify({ name: 'plain' }));
    // A previously generated caller carries the pass-through; regeneration must strip it.
    fs.writeFileSync(
      path.join(workflowsPath, 'test.yml'),
      `name: Test
on:
  pull_request:
jobs:
  test:
    uses: WillBooster/reusable-workflows/.github/workflows/test.yml@main
    secrets:
      VERDACCIO_TOKEN: \${{ secrets.VERDACCIO_TOKEN }}
`
    );
    await generateWorkflows(createConfig({ dirPath, isRoot: true }));

    const job = readCallerJob(workflowsPath);
    expect(job.secrets?.VERDACCIO_TOKEN).toBeUndefined();
    expect(job.secrets?.TAKUMI_GUARD_TOKEN).toBe('${{ secrets.TAKUMI_GUARD_TOKEN }}');
  });
});

test('passes VERDACCIO_TOKEN when a private package is depended upon', async () => {
  await withTempWorkflowsRepo('wbfy-verdaccio-injection-', async (dirPath, workflowsPath) => {
    fs.writeFileSync(
      path.join(dirPath, 'package.json'),
      JSON.stringify({ name: 'consumer', devDependencies: { '@willbooster-private/agentic-workflows': '1.0.0' } })
    );
    await generateWorkflows(createConfig({ dirPath, isRoot: true }));

    const job = readCallerJob(workflowsPath);
    expect(job.secrets?.VERDACCIO_TOKEN).toBe('${{ secrets.VERDACCIO_TOKEN }}');
    expect(job.secrets?.TAKUMI_GUARD_TOKEN).toBe('${{ secrets.TAKUMI_GUARD_TOKEN }}');
  });
});

test('passes VERDACCIO_PUBLISH_TOKEN only to the release caller of a repository publishing to Verdaccio', async () => {
  await withTempWorkflowsRepo('wbfy-verdaccio-injection-', async (dirPath, workflowsPath) => {
    fs.writeFileSync(path.join(dirPath, 'package.json'), JSON.stringify({ name: '@willbooster-private/example' }));
    const config = createConfig({ dirPath, isRoot: true });
    config.depending.semanticRelease = true;
    config.release.branches = ['main'];
    await generateWorkflows(config);

    expect(readCallerJob(workflowsPath, 'release.yml').secrets?.VERDACCIO_PUBLISH_TOKEN).toBe(
      '${{ secrets.VERDACCIO_PUBLISH_TOKEN }}'
    );
    expect(readCallerJob(workflowsPath).secrets?.VERDACCIO_PUBLISH_TOKEN).toBeUndefined();

    fs.writeFileSync(
      path.join(dirPath, 'package.json'),
      JSON.stringify({ name: '@willbooster-private/example', private: true })
    );
    await generateWorkflows(config);

    expect(readCallerJob(workflowsPath, 'release.yml').secrets?.VERDACCIO_PUBLISH_TOKEN).toBeUndefined();
  });
});

test('lets only the release job of a private repository publishing to Verdaccio prove its identity', async () => {
  await withTempWorkflowsRepo('wbfy-verdaccio-injection-', async (dirPath, workflowsPath) => {
    const config = createConfig({ dirPath, isRoot: true, isPublicRepo: false });
    config.depending.semanticRelease = true;
    config.release.branches = ['main'];
    const generate = async (manifest: object): Promise<unknown> => {
      fs.writeFileSync(path.join(dirPath, 'package.json'), JSON.stringify(manifest));
      await generateWorkflows(config);
      return YAML.parse(fs.readFileSync(path.join(workflowsPath, 'release.yml'), 'utf8'));
    };

    const publisher = { name: '@willbooster-private/example' };
    const workflow = await generate(publisher);
    expect(workflow).toMatchObject({
      permissions: { contents: 'write' },
      jobs: { release: { permissions: { contents: 'write', 'id-token': 'write' } } },
    });
    const { jobs, ...rest } = workflow as { jobs: object };
    const extended = { ...rest, jobs: { ...jobs, other: { 'runs-on': ['self-hosted'], steps: [{ run: 'true' }] } } };
    fs.writeFileSync(path.join(workflowsPath, 'release.yml'), YAML.stringify(extended));
    expect(await generate(publisher)).toEqual(extended);
    expect(workflow).not.toHaveProperty('permissions.id-token');

    const withdrawn = await generate({ ...publisher, private: true });
    expect(withdrawn).toMatchObject({ permissions: { contents: 'write' } });
    expect(withdrawn).not.toHaveProperty('permissions.id-token');
    expect(withdrawn).not.toHaveProperty('jobs.release.permissions');
  });
});
