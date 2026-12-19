import { expect, test } from 'bun:test';

import { errorify, getErrorMessage, withRetry } from '../../src/error.js';

test('errorify keeps a diagnostic for values JSON cannot serialize', () => {
  expect(errorify(undefined).message).toBe('undefined');
  expect(errorify(Symbol('reason')).message).toBe('Symbol(reason)');
  expect(errorify({ a: 1 }).message).toBe('{"a":1}');
});

test('errorify converts instead of throwing when no representation works', () => {
  // It runs in catch blocks, where a throw would replace the error it was asked to convert.
  const unrepresentable = {
    toJSON: () => {},
    toString: () => {
      throw new Error('coercion failed');
    },
  };
  expect(errorify(unrepresentable).message).toBe('');
  expect(errorify(1n).message).toBe('1');
});

test('withRetry waits as long as getSleepMilliseconds decides while advancing its own backoff', async () => {
  const decided: number[] = [];
  const startedAt = Date.now();
  // oxlint-disable-next-line typescript/await-thenable -- Bun's rejection matcher is asynchronous despite its type.
  await expect(
    withRetry(
      () => {
        throw new Error('fail');
      },
      {
        retryCount: 3,
        sleepMilliseconds: 1,
        updateSleepMilliseconds: (ms) => ms * 10,
        getSleepMilliseconds: (_, ms) => {
          decided.push(ms);
          return 100;
        },
      }
    )
  ).rejects.toThrow('fail');
  expect(decided).toEqual([1, 10]);
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(190);
});

test('getErrorMessage answers the message of an Error and a string for any other thrown value without throwing', () => {
  expect(getErrorMessage(new TypeError('bad'))).toBe('bad');
  expect(getErrorMessage('plain')).toBe('plain');
  expect(getErrorMessage(Object.create(null))).toBe('[object Object]');
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('trap');
      },
    }
  );
  expect(getErrorMessage(throwingProxy)).toBe('Unknown error');
  const throwingGetters = {
    toString() {
      throw new Error('toString');
    },
    get [Symbol.toStringTag]() {
      throw new Error('tag');
    },
  };
  expect(getErrorMessage(throwingGetters)).toBe('Unknown error');
  const throwingPrototypeProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('prototype');
      },
    }
  );
  expect(getErrorMessage(throwingPrototypeProxy)).toBe('[object Object]');
});

test('getErrorMessage answers the fallback instead of the string form of a thrown non-Error', () => {
  expect(getErrorMessage(new Error('bad'), 'Failed')).toBe('bad');
  // A drop-in for `error instanceof Error ? error.message : fallback`, so an empty message is kept.
  // oxlint-disable-next-line unicorn/error-message -- the empty message is the case under test.
  const emptyMessageError = new Error('');
  expect(getErrorMessage(emptyMessageError, 'Failed')).toBe('');
  expect(getErrorMessage(emptyMessageError)).toBe('');
  expect(getErrorMessage('plain', 'Failed')).toBe('Failed');
  expect(getErrorMessage(undefined, 'Failed')).toBe('Failed');
  const throwingProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('prototype');
      },
    }
  );
  expect(getErrorMessage(throwingProxy, 'Failed')).toBe('Failed');
});
