/**
 * Whether the Levenshtein distance between the strings is at most `maxDistance`. The cost grows with
 * `maxDistance` and the length of equal parts, not with the product of the lengths (Ukkonen's algorithm).
 */
export function isWithinEditDistance(a: string, b: string, maxDistance: number): boolean {
  // On the diagonal d, the first i characters of `a` are aligned with the first i + d characters of `b`.
  const lastDiagonal = b.length - a.length;
  if (Math.abs(lastDiagonal) > maxDistance) return false;

  // The largest i that the edits so far reach on each diagonal, stored at d + center.
  const center = maxDistance + 1;
  const reaches = new Int32Array(2 * maxDistance + 3).fill(-1);
  for (let distance = 0; distance <= maxDistance; distance++) {
    // The other diagonals are out of reach, or too far from the last one for the remaining edits.
    const first = Math.max(-distance, lastDiagonal - (maxDistance - distance));
    const last = Math.min(distance, lastDiagonal + (maxDistance - distance));
    let previousReach = reaches[first + center - 1] ?? -1;
    for (let diagonal = first; diagonal <= last; diagonal++) {
      const currentReach = reaches[diagonal + center] ?? -1;
      const nextReach = reaches[diagonal + center + 1] ?? -1;
      // An insertion, a substitution, and a deletion.
      let i = Math.max(previousReach, currentReach + 1, nextReach + 1);
      while (i < a.length && a[i] === b[i + diagonal]) i++;
      if (diagonal === lastDiagonal && i >= a.length) return true;
      reaches[diagonal + center] = i;
      previousReach = currentReach;
    }
  }
  return false;
}
