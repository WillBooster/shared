import { parseDocument } from '@willbooster/toml';

export function setTomlTableValue(
  content: string,
  table: string,
  key: string,
  value: string | string[] | Record<string, string | string[]>
): string {
  const document = parseDocument(content);
  document.setIn([table, key], value);
  return document.toString();
}
