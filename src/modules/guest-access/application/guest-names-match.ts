export function guestNamesMatch(supplied: string, expected: string): boolean {
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[^\p{L}\p{N}\s]/gu, '')
      .split(/\s+/)
      .filter(Boolean)
      .sort()
      .join(' ');
  const suppliedName = normalize(supplied);
  return Boolean(suppliedName) && suppliedName === normalize(expected);
}
