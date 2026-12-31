import { expect, test } from 'bun:test';

import { isWithinEditDistance } from '../../src/utils/editDistance.js';

test.each([
  ['', '', 0, true],
  ['', 'abc', 2, false],
  ['', 'abc', 3, true],
  ['same', 'same', 0, true],
  ['kitten', 'sitting', 3, true],
  ['kitten', 'sitting', 2, false],
  ['ab', 'cd', 10, true],
])('isWithinEditDistance(%j, %j, %d) is %p', (a, b, maxDistance, expected) => {
  expect(isWithinEditDistance(a, b, maxDistance)).toBe(expected);
});

test('agrees with the full edit distance matrix for every limit', () => {
  const random = createSeededRandom(1);
  const randomText = (): string => Array.from({ length: random(9) }, () => 'abc'[random(3)]).join('');
  for (let count = 0; count < 3000; count++) {
    const a = randomText();
    const b = randomText();
    const distance = computeEditDistance(a, b);
    for (let maxDistance = 0; maxDistance <= 10; maxDistance++) {
      const actual = isWithinEditDistance(a, b, maxDistance);
      expect({ a, b, maxDistance, actual }).toEqual({ a, b, maxDistance, actual: distance <= maxDistance });
    }
  }
});

function computeEditDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      next.push(Math.min(substitution, row[j]! + 1, next[j - 1]! + 1));
    }
    row = next;
  }
  return row[b.length]!;
}

function createSeededRandom(seed: number): (max: number) => number {
  let state = seed;
  return (max) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % max;
  };
}
