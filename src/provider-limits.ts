/**
 * Provider API limits for image handling.
 *
 * All values are sourced from Anthropic's public documentation
 * and verified in anchor.md. These are the most restrictive limits
 * across supported providers, making them safe defaults for all.
 */
interface ProviderLimits {
  /** Max pixel dimension (width or height) for a single image. */
  maxDimensionSingle: number;
  /** Max pixel dimension when more than `multiThreshold` images are present. */
  maxDimensionMulti: number;
  /** Image count that triggers the stricter `maxDimensionMulti` limit. */
  multiThreshold: number;
  /** Max bytes per individual image. */
  maxImageSize: number;
  /** Max total request payload in bytes. */
  maxPayloadSize: number;
  /** Max images per API request. */
  maxImages: number;
  /** Pixel threshold above which the provider auto-resizes server-side.
   *  1568px is Anthropic's documented value — images above this are resized
   *  to fit within 1568x1568 before token calculation. Not overridable via
   *  env var because this is provider behavior, not plugin policy. */
  autoResizeThreshold: number;
}

/**
 * Resolved limits including our own plugin-specific settings
 * layered on top of provider limits.
 */
export interface ResolvedLimits extends ProviderLimits {
  /** Max images to keep in context (our own limit, not from Anthropic). */
  maxContextImages: number;
  /** Max bytes per image for hard enforcement in Layer 2 (defaults to maxImageSize). */
  maxImageBytes: number;
  /** Context window size in tokens, for percentage display (defaults to 200K). */
  maxContextWindowTokens: number;
}

/** Anthropic's verified API limits (from anchor.md). */
const ANTHROPIC_DEFAULTS: Readonly<ProviderLimits> = {
  maxDimensionSingle: 8000,
  maxDimensionMulti: 2000,
  multiThreshold: 20,
  maxImageSize: 5 * 1024 * 1024,
  maxPayloadSize: 32 * 1024 * 1024,
  maxImages: 100,
  autoResizeThreshold: 1568,
};

/**
 * Default for our own context image limit.
 *
 * Set to 20 to match Anthropic's dimension threshold — at ≤20 images,
 * each can be up to 8000px. Above 20, the limit drops to 2000px, which
 * normal viewport screenshots (2560×1600 at 2x DPR) would exceed.
 */
const DEFAULT_MAX_CONTEXT_IMAGES = 20;

/**
 * Provider defaults registry. Currently only Anthropic — extensible for
 * future providers (OpenAI, Google Gemini) with more permissive limits.
 */
const PROVIDER_DEFAULTS: Readonly<Record<string, Readonly<ProviderLimits>>> = {
  anthropic: ANTHROPIC_DEFAULTS,
};

/**
 * Maps environment variable names to the ProviderLimits or ResolvedLimits
 * property they override.
 */
/**
 * Maps environment variable names to the ResolvedLimits property they override.
 *
 * Note on MEDIA_GUARD_MAX_IMAGE_SIZE vs MEDIA_GUARD_MAX_IMAGE_BYTES:
 * - MAX_IMAGE_SIZE → `maxImageSize`: Anthropic's per-image API limit, used in Layer 3 payload estimation.
 * - MAX_IMAGE_BYTES → `maxImageBytes`: Plugin's Layer 2 hard enforcement threshold (defaults to maxImageSize).
 *   Override this if you want Layer 2 to block at a different threshold than the provider limit.
 */
const ENV_MAP: ReadonlyArray<readonly [envVar: string, key: keyof ResolvedLimits]> = [
  ["MEDIA_GUARD_MAX_DIMENSION", "maxDimensionSingle"],
  ["MEDIA_GUARD_MAX_DIMENSION_MULTI", "maxDimensionMulti"],
  ["MEDIA_GUARD_MULTI_THRESHOLD", "multiThreshold"],
  ["MEDIA_GUARD_MAX_IMAGE_SIZE", "maxImageSize"],
  ["MEDIA_GUARD_MAX_PAYLOAD_SIZE", "maxPayloadSize"],
  ["MEDIA_GUARD_MAX_IMAGES", "maxImages"],
  ["MEDIA_GUARD_MAX_CONTEXT_IMAGES", "maxContextImages"],
  ["MEDIA_GUARD_MAX_IMAGE_BYTES", "maxImageBytes"],
  ["MEDIA_GUARD_CONTEXT_WINDOW_TOKENS", "maxContextWindowTokens"],
] as const;

/**
 * Parse a string as a positive integer. Returns `undefined` if the value
 * is not a valid positive integer (NaN, zero, negative, fractional).
 */
function parsePositiveInt(value: string): number | undefined {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  // Reject fractional strings like "3.5" that parseInt would parse as 3
  if (value.trim() !== String(parsed)) return undefined;
  return parsed;
}

/** Logging function signature shared across plugin modules. */
export type LogFn = (level: "debug" | "info" | "warn" | "error", message: string) => void;

/**
 * Resolve provider limits with environment variable overrides applied.
 *
 * Env vars are read at call time (not module load time).
 * Callers should call this once at plugin init and cache the result.
 *
 * @param provider - Provider name (defaults to "anthropic", the most restrictive).
 * @param log - Optional logger; receives warnings when env vars are set but fail to parse.
 * @returns Fully resolved limits with env overrides merged over provider defaults.
 */
export function resolveLimits(provider?: string, log?: LogFn): ResolvedLimits {
  const providerKey = provider ?? "anthropic";
  const base = PROVIDER_DEFAULTS[providerKey] ?? ANTHROPIC_DEFAULTS;

  const resolved: ResolvedLimits = {
    ...base,
    maxContextImages: DEFAULT_MAX_CONTEXT_IMAGES,
    maxImageBytes: base.maxImageSize,
    maxContextWindowTokens: 1_000_000,
  };

  for (const [envVar, key] of ENV_MAP) {
    const raw = process.env[envVar];
    if (raw === undefined) continue;

    const parsed = parsePositiveInt(raw);
    if (parsed !== undefined) {
      resolved[key] = parsed;
    } else {
      log?.("warn", `Invalid value for ${envVar}="${raw}" — must be a positive integer. Using default.`);
    }
  }

  return resolved;
}
