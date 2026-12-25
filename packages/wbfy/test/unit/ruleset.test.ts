import { expect, test } from 'bun:test';

import { listReusableTestChecks } from '../../src/github/ruleset.js';

test('only the jobs that always call the reusable test workflow become required checks', () => {
  const testWorkflow = `
name: Test
on:
  pull_request:
jobs:
  test:
    uses: WillBooster/reusable-workflows/.github/workflows/test.yml@main
  test-slow:
    uses: WillBooster/reusable-workflows/.github/workflows/test.yml@main
    with:
      custom_test_command: test/slow
      paths: '["slow/**"]'
  test-sometimes:
    if: github.event_name == 'push'
    uses: WillBooster/reusable-workflows/.github/workflows/test.yml@main
  test-elsewhere:
    uses: ./.github/workflows/test.yml
  test-rust:
    uses: WillBooster/reusable-workflows/.github/workflows/test-rust.yml@main
  own-steps:
    runs-on: ubuntu-latest
    steps:
      - run: exit 0
`;
  expect(listReusableTestChecks(testWorkflow)).toEqual(['test / test', 'test-slow / test']);
});
