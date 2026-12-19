import { describe, expect, it } from 'bun:test';

import { spawnAsync } from '../../src/spawn.js';

describe('spawn', () => {
  it.each([['ls'], ['ls -al']])('spawn "%s" successfully', async (commandWithArgs) => {
    const [command, ...args] = commandWithArgs.split(' ') as [string, ...string[]];
    const ret = await spawnAsync(command, args);
    expect(ret.pid).toBeGreaterThan(0);
    expect(ret.stdout).toBeTruthy();
    expect(ret.stderr).toBeFalsy();
    expect(ret.signal).toBeNull();
    expect(ret.status).toBe(0);
  });

  it.each([['echo'], ['echo 1']])('spawn "%s" without args successfully', async (command) => {
    const ret = await spawnAsync(command, undefined, { shell: true });
    expect(ret.pid).toBeGreaterThan(0);
    expect(ret.stdout).toBeTruthy();
    expect(ret.stderr).toBeFalsy();
    expect(ret.signal).toBeNull();
    expect(ret.status).toBe(0);
  });

  it.each([['ls ----']])('get non-zero code from "%s"', async (commandWithArgs) => {
    const [command, ...args] = commandWithArgs.split(' ') as [string, ...string[]];
    const ret = await spawnAsync(command, args);
    expect(ret.pid).toBeGreaterThan(0);
    expect(ret.stdout).toBeFalsy();
    expect(ret.stderr).toBeTruthy();
    expect(ret.signal).toBeNull();
    expect(ret.status).not.toBe(0);
  });

  it.each([
    [undefined, ''],
    ['input', 'input'],
  ])('closes stdin after the input %p like spawnSync', async (input, expectedStdout) => {
    const ret = await spawnAsync('cat', [], { input });
    expect(ret.stdout).toBe(expectedStdout);
    expect(ret.status).toBe(0);
  });

  it('failed to spawn "lll"', async () => {
    // oxlint-disable-next-line typescript/await-thenable -- Bun's async matcher has a synchronous type.
    await expect(spawnAsync('lll')).rejects.toThrow();
  });
});
