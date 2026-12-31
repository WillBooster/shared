import { describe, expect, it } from 'bun:test';

import { normalizeArgs, type ScriptArgv } from '../../../src/scripts/scriptOptions.js';

describe('normalizeArgs', () => {
  it('escapes shell-sensitive arguments', () => {
    const argv: ScriptArgv = {
      args: ['space value', `semi;colon`, `quo'te`, `double"quote`, '--host', '0.0.0.0'],
      dockerOptions: [`name=quo'ted`],
    };

    normalizeArgs(argv);

    expect(argv.normalizedArgsText).toBe(
      String.raw`'space value' 'semi;colon' 'quo'\''te' 'double"quote' --host 0.0.0.0`
    );
    expect(argv.normalizedDockerOptionsText).toBe(String.raw`'name=quo'\''ted'`);
  });
});
