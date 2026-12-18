/**
 * Deep merge two plain-object config trees. Arrays are replaced wholesale
 * (not concatenated) so local overrides of a `steps` list behave
 * predictably. The override value wins on every leaf.
 */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override;
  }

  // Spread creates own properties even for "__proto__", so validation can
  // reject unsafe names in local overrides just as it does in the base.
  const result: Record<string, unknown> = { ...base, ...override };
  for (const [key, value] of Object.entries(override)) {
    const existing = base[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    }
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
