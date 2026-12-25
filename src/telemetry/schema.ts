export const TELEMETRY_SCHEMA = 1;

export const TELEMETRY_MODES = ["shaper", "passthrough"] as const;
export type TelemetryMode = (typeof TELEMETRY_MODES)[number];

export const TELEMETRY_BATCH_KEYS = [
  "schema",
  "version",
  "mode",
  "sessions",
  "calls",
  "tokens_saved",
  "pruned_bytes",
  "pruned_fields",
  "expand_calls",
  "errors",
] as const;

export type TelemetryBatch = {
  schema: typeof TELEMETRY_SCHEMA;
  version: string;
  mode: TelemetryMode;
  sessions: number;
  calls: number;
  tokens_saved: number;
  pruned_bytes: number;
  pruned_fields: number;
  expand_calls: number;
  errors: number;
};

export const TELEMETRY_LIMITS = {
  versionLength: 32,
  sessions: { min: 1, max: 1000 },
  calls: { min: 0, max: 1_000_000_000 },
  tokens_saved: { min: 0, max: 1_000_000_000_000 },
  pruned_bytes: { min: 0, max: 1_000_000_000_000 },
  pruned_fields: { min: 0, max: 1_000_000_000 },
  expand_calls: { min: 0, max: 1_000_000_000 },
  errors: { min: 0, max: 1_000_000_000 },
} as const;

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const BATCH_KEY_SET = new Set<string>(TELEMETRY_BATCH_KEYS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validInt(value: unknown, limit: { min: number; max: number }): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= limit.min &&
    value <= limit.max
  );
}

/** Strict v1 batch: exact keys, types and limits; anything else is rejected. */
export function validateTelemetryBatch(value: unknown): TelemetryBatch | undefined {
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== TELEMETRY_BATCH_KEYS.length) return undefined;
  for (const key of keys) if (!BATCH_KEY_SET.has(key)) return undefined;
  if (value.schema !== TELEMETRY_SCHEMA) return undefined;
  const version = value.version;
  if (
    typeof version !== "string" ||
    version.length === 0 ||
    version.length > TELEMETRY_LIMITS.versionLength ||
    !VERSION_RE.test(version)
  ) {
    return undefined;
  }
  const mode = value.mode;
  if (typeof mode !== "string" || !(TELEMETRY_MODES as readonly string[]).includes(mode)) return undefined;
  if (!validInt(value.sessions, TELEMETRY_LIMITS.sessions)) return undefined;
  if (!validInt(value.calls, TELEMETRY_LIMITS.calls)) return undefined;
  if (!validInt(value.tokens_saved, TELEMETRY_LIMITS.tokens_saved)) return undefined;
  if (!validInt(value.pruned_bytes, TELEMETRY_LIMITS.pruned_bytes)) return undefined;
  if (!validInt(value.pruned_fields, TELEMETRY_LIMITS.pruned_fields)) return undefined;
  if (!validInt(value.expand_calls, TELEMETRY_LIMITS.expand_calls)) return undefined;
  if (!validInt(value.errors, TELEMETRY_LIMITS.errors)) return undefined;
  return {
    schema: TELEMETRY_SCHEMA,
    version,
    mode: mode as TelemetryMode,
    sessions: value.sessions,
    calls: value.calls,
    tokens_saved: value.tokens_saved,
    pruned_bytes: value.pruned_bytes,
    pruned_fields: value.pruned_fields,
    expand_calls: value.expand_calls,
    errors: value.errors,
  };
}
