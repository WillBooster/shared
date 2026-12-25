/**
 * Returns a copy of `parsed` whose values have their variable references expanded.
 *
 * - `$NAME` and `${NAME}` become the value of `NAME`, or an empty string when it is unset.
 * - `${NAME:-default}` becomes `default` (which may contain references) when `NAME` is unset or empty.
 * - `\$` becomes a literal `$`. Any other text, including any other `$`, is kept as is.
 *
 * A name is looked up in `parsed` first, whatever the definition order, and then in `inheritedEnv`,
 * whose values are inserted literally. As in a shell, a value referencing its own name
 * (e.g. `PATH=$PATH:/x`) gets the inherited value.
 *
 * @throws if values in `parsed` reference each other in a cycle.
 */
export function expandEnv(
  parsed: Readonly<Record<string, string>>,
  inheritedEnv: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const expandedValues = new Map<string, string>();

  const expandKey = (key: string, referrers: readonly string[]): string => {
    const cachedValue = expandedValues.get(key);
    if (cachedValue !== undefined) return cachedValue;

    const path = [...referrers, key];
    if (referrers.includes(key)) {
      throw new Error(`Environment variables form a reference cycle: ${path.slice(path.indexOf(key)).join(' -> ')}`);
    }
    const expandedValue = expandReferences(parsed[key]!, (name) => {
      if (name !== key && Object.hasOwn(parsed, name)) return expandKey(name, path);
      return Object.hasOwn(inheritedEnv, name) ? inheritedEnv[name] : undefined;
    });
    expandedValues.set(key, expandedValue);
    return expandedValue;
  };

  return Object.fromEntries(Object.keys(parsed).map((key) => [key, expandKey(key, [])]));
}

function expandReferences(text: string, lookUp: (name: string) => string | undefined): string {
  let expandedText = '';
  let index = 0;
  for (const match of text.matchAll(/\\\$|\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(\}|:-))/g)) {
    // The previous reference's default contains this match.
    if (match.index < index) continue;

    expandedText += text.slice(index, match.index);
    index = match.index + match[0].length;
    const name = match[1] ?? match[2];
    if (name === undefined) {
      expandedText += '$';
    } else if (match[3] === ':-') {
      const closingBraceIndex = findClosingBraceIndex(text, index);
      if (closingBraceIndex === undefined) {
        expandedText += match[0];
        continue;
      }
      expandedText += lookUp(name) || expandReferences(text.slice(index, closingBraceIndex), lookUp);
      index = closingBraceIndex + 1;
    } else {
      expandedText += lookUp(name) ?? '';
    }
  }
  return expandedText + text.slice(index);
}

function findClosingBraceIndex(text: string, startIndex: number): number | undefined {
  let depth = 0;
  for (const match of text.slice(startIndex).matchAll(/\\\$|\$\{|\}/g)) {
    if (match[0] === '${') {
      depth++;
    } else if (match[0] === '}') {
      if (depth === 0) return startIndex + match.index;
      depth--;
    }
  }
  return undefined;
}
