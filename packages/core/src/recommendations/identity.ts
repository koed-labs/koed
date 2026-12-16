import { createHash } from "node:crypto";

export const fingerprintVersion = "sha256-nfc-lf-trim-v1";

export function normalizePrompt(text: string): string {
  return text.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export function fingerprint(normalizedText: string): string {
  return createHash("sha256").update(normalizedText).digest("hex");
}

export function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

export function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function groupBy<T>(
  items: Iterable<T>,
  getKey: (item: T) => string
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = getKey(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}
