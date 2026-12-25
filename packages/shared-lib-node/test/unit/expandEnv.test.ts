import { describe, expect, it } from 'bun:test';

import { expandEnv } from '../../src/expandEnv.js';

describe('expandEnv()', () => {
  it('resolves references whatever the definition order', () => {
    expect(expandEnv({ URL: 'https://${HOST}:$PORT/', HOST: '$SUB.example', SUB: 'api', PORT: '80' }, {})).toEqual({
      URL: 'https://api.example:80/',
      HOST: 'api.example',
      SUB: 'api',
      PORT: '80',
    });
  });

  it('prefers a parsed value to an inherited one except in the value of the same name', () => {
    expect(
      expandEnv({ PATH: '$PATH:/x', BIN: '$PATH', EMPTY: '', REF: '[$EMPTY]' }, { PATH: '/bin', EMPTY: 'inherited' })
    ).toEqual({ PATH: '/bin:/x', BIN: '/bin:/x', EMPTY: '', REF: '[]' });
  });

  it('uses a default only for an unset or empty variable', () => {
    expect(
      expandEnv(
        {
          SET: '${A:-x}',
          EMPTY: '${B:-x}',
          UNSET: '${C:-x}',
          NESTED: '<${C:-${B:-$A}/${C}}>',
          BLANK: '[${C:-}]',
          SELF: '${SELF:-x}',
        },
        { A: 'a', B: '' }
      )
    ).toEqual({ SET: 'a', EMPTY: 'x', UNSET: 'x', NESTED: '<a/>', BLANK: '[]', SELF: 'x' });
  });

  it('never expands a substituted value again', () => {
    expect(
      expandEnv({ REF: '$SECRET', COPY: '$ESCAPED', ESCAPED: String.raw`\$A` }, { SECRET: 'p$A${A}\\$', A: 'a' })
    ).toEqual({
      REF: 'p$A${A}\\$',
      COPY: '$A',
      ESCAPED: '$A',
    });
  });

  it('keeps any other dollar sign', () => {
    const parsed = { A: '$', B: '$1 $(id) $$', C: '${A-x} ${A:+x} ${}', D: '${A', E: '${X:-$1' };
    expect(expandEnv(parsed, {})).toEqual(parsed);
  });

  it('treats names of Object.prototype members as unset', () => {
    expect(expandEnv({ A: '[$constructor]' }, {})).toEqual({ A: '[]' });
  });

  it('reports a reference cycle by its keys without their values', () => {
    expect(() => expandEnv({ START: '$A', A: 'secret1$B', B: 'secret2${C:-$A}' }, {})).toThrow(
      /^Environment variables form a reference cycle: A -> B -> A$/
    );
  });

  it('does not change its arguments', () => {
    const parsed = Object.freeze({ A: '$B', B: '$C' });
    const inheritedEnv = Object.freeze({ C: 'c' });
    expect(expandEnv(parsed, inheritedEnv)).toEqual({ A: 'c', B: 'c' });
  });
});
