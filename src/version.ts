/**
 * Compare dotted numeric version strings, ignoring prerelease/build suffixes.
 * GitHub's latest-release endpoint returns stable releases for this updater.
 */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] => {
    const core = value.trim().replace(/^v/i, "").split(/[+-]/, 1)[0];
    if (!/^\d+(\.\d+)*$/.test(core)) {
      throw new Error(`Invalid version: ${value}`);
    }
    return core.split(".").map((part) => Number.parseInt(part, 10));
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference > 0 ? 1 : -1;
  }
  return 0;
}
