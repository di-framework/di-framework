import type { ConfigKeyCase } from './types.ts';

/**
 * `DATABASE_HOST` → `databaseHost`, `host` → `host`.
 */
export function toCamelCase(segment: string): string {
  const lower = segment.toLowerCase();
  return lower.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

export function transformKeySegment(segment: string, keyCase: ConfigKeyCase): string {
  if (keyCase === 'preserve') return segment;
  if (keyCase === 'lower') return segment.toLowerCase();
  return toCamelCase(segment);
}

const NUMERIC_LITERAL = /^-?\d+(\.\d+)?$/;
const LEADING_ZERO = /^-?0\d/;

/**
 * Coerce common env string forms: booleans, integers, floats. Empty string stays `''`.
 *
 * A numeric-looking string is only converted when the conversion does not change
 * what it says. It stays a string when it has a leading zero (`"0022"`, `"02134"`;
 * typically a mode, postal code or identifier) or when its magnitude is beyond
 * `Number.MAX_SAFE_INTEGER` (`"9007199254740993"`), where `Number` would round it.
 */
export function coerceEnvValue(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (raw === 'undefined') return undefined;

  if (NUMERIC_LITERAL.test(raw) && !LEADING_ZERO.test(raw)) {
    const value = Number(raw);
    if (Math.abs(value) <= Number.MAX_SAFE_INTEGER) return value;
    return raw;
  }

  // JSON object/array literals
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }

  return raw;
}
