import { describe, test, expect, beforeEach, afterEach } from "bun:test";

import { resolveLimits } from "../src/provider-limits.js";
import type { LogFn } from "../src/provider-limits.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Env vars that resolveLimits reads. Captured/restored around each test. */
const MANAGED_ENV_VARS = [
  "MEDIA_GUARD_MAX_DIMENSION",
  "MEDIA_GUARD_MAX_DIMENSION_MULTI",
  "MEDIA_GUARD_MULTI_THRESHOLD",
  "MEDIA_GUARD_MAX_IMAGE_SIZE",
  "MEDIA_GUARD_MAX_PAYLOAD_SIZE",
  "MEDIA_GUARD_MAX_IMAGES",
  "MEDIA_GUARD_MAX_CONTEXT_IMAGES",
  "MEDIA_GUARD_MAX_IMAGE_BYTES",
  "MEDIA_GUARD_CONTEXT_WINDOW_TOKENS",
] as const;

type EnvSnapshot = Record<string, string | undefined>;

function snapshotEnv(): EnvSnapshot {
  const snap: EnvSnapshot = {};
  for (const key of MANAGED_ENV_VARS) {
    snap[key] = process.env[key];
  }
  return snap;
}

function restoreEnv(snap: EnvSnapshot): void {
  for (const [key, value] of Object.entries(snap)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function clearManagedEnv(): void {
  for (const key of MANAGED_ENV_VARS) {
    delete process.env[key];
  }
}

/** Collects log messages for inspection. */
function createTestLogger(): { log: LogFn; messages: Array<{ level: string; message: string }> } {
  const messages: Array<{ level: string; message: string }> = [];
  const log: LogFn = (level, message) => {
    messages.push({ level, message });
  };
  return { log, messages };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("resolveLimits", () => {
  let envSnapshot: EnvSnapshot;

  beforeEach(() => {
    envSnapshot = snapshotEnv();
    clearManagedEnv();
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
  });

  // -------------------------------------------------------------------------
  // Default limits (no env vars)
  // -------------------------------------------------------------------------

  describe("default limits", () => {
    test("returns Anthropic defaults when no env vars are set", () => {
      const limits = resolveLimits();

      expect(limits.maxDimensionSingle).toBe(8000);
      expect(limits.maxDimensionMulti).toBe(2000);
      expect(limits.multiThreshold).toBe(20);
      expect(limits.maxImageSize).toBe(5 * 1024 * 1024);
      expect(limits.maxPayloadSize).toBe(32 * 1024 * 1024);
      expect(limits.maxImages).toBe(100);
      expect(limits.autoResizeThreshold).toBe(1568);
    });

    test("sets plugin-specific defaults", () => {
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(20);
      expect(limits.maxImageBytes).toBe(5 * 1024 * 1024); // Defaults to maxImageSize
      expect(limits.maxContextWindowTokens).toBe(1_000_000);
    });

    test("uses anthropic defaults when provider is undefined", () => {
      const explicit = resolveLimits("anthropic");
      const implicit = resolveLimits(undefined);
      const omitted = resolveLimits();

      expect(explicit.maxDimensionSingle).toBe(implicit.maxDimensionSingle);
      expect(explicit.maxDimensionMulti).toBe(implicit.maxDimensionMulti);
      expect(explicit.multiThreshold).toBe(implicit.multiThreshold);
      expect(omitted.maxDimensionSingle).toBe(implicit.maxDimensionSingle);
    });

    test("falls back to anthropic defaults for unknown provider", () => {
      const limits = resolveLimits("unknown-provider");

      expect(limits.maxDimensionSingle).toBe(8000);
      expect(limits.maxDimensionMulti).toBe(2000);
    });
  });

  // -------------------------------------------------------------------------
  // Env var overrides
  // -------------------------------------------------------------------------

  describe("env var overrides", () => {
    test("MEDIA_GUARD_MAX_DIMENSION overrides maxDimensionSingle", () => {
      process.env.MEDIA_GUARD_MAX_DIMENSION = "4000";
      const limits = resolveLimits();

      expect(limits.maxDimensionSingle).toBe(4000);
      // Other limits unchanged
      expect(limits.maxDimensionMulti).toBe(2000);
    });

    test("MEDIA_GUARD_MAX_DIMENSION_MULTI overrides maxDimensionMulti", () => {
      process.env.MEDIA_GUARD_MAX_DIMENSION_MULTI = "1000";
      const limits = resolveLimits();

      expect(limits.maxDimensionMulti).toBe(1000);
    });

    test("MEDIA_GUARD_MULTI_THRESHOLD overrides multiThreshold", () => {
      process.env.MEDIA_GUARD_MULTI_THRESHOLD = "10";
      const limits = resolveLimits();

      expect(limits.multiThreshold).toBe(10);
    });

    test("MEDIA_GUARD_MAX_CONTEXT_IMAGES overrides maxContextImages", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "5";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(5);
    });

    test("MEDIA_GUARD_MAX_IMAGE_BYTES overrides maxImageBytes independently of maxImageSize", () => {
      process.env.MEDIA_GUARD_MAX_IMAGE_BYTES = "1048576"; // 1MB
      const limits = resolveLimits();

      expect(limits.maxImageBytes).toBe(1048576);
      expect(limits.maxImageSize).toBe(5 * 1024 * 1024); // Unchanged
    });

    test("MEDIA_GUARD_CONTEXT_WINDOW_TOKENS overrides maxContextWindowTokens", () => {
      process.env.MEDIA_GUARD_CONTEXT_WINDOW_TOKENS = "500000";
      const limits = resolveLimits();

      expect(limits.maxContextWindowTokens).toBe(500000);
    });

    test("MEDIA_GUARD_MAX_IMAGE_SIZE overrides maxImageSize", () => {
      process.env.MEDIA_GUARD_MAX_IMAGE_SIZE = "10485760"; // 10MB
      const limits = resolveLimits();

      expect(limits.maxImageSize).toBe(10485760);
    });

    test("MEDIA_GUARD_MAX_PAYLOAD_SIZE overrides maxPayloadSize", () => {
      process.env.MEDIA_GUARD_MAX_PAYLOAD_SIZE = "67108864"; // 64MB
      const limits = resolveLimits();

      expect(limits.maxPayloadSize).toBe(67108864);
    });

    test("MEDIA_GUARD_MAX_IMAGES overrides maxImages", () => {
      process.env.MEDIA_GUARD_MAX_IMAGES = "50";
      const limits = resolveLimits();

      expect(limits.maxImages).toBe(50);
    });

    test("multiple env vars can be set simultaneously", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "3";
      process.env.MEDIA_GUARD_MAX_DIMENSION = "4000";
      process.env.MEDIA_GUARD_CONTEXT_WINDOW_TOKENS = "100000";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(3);
      expect(limits.maxDimensionSingle).toBe(4000);
      expect(limits.maxContextWindowTokens).toBe(100000);
      // Non-overridden values remain default
      expect(limits.maxDimensionMulti).toBe(2000);
    });
  });

  // -------------------------------------------------------------------------
  // Invalid env var values
  // -------------------------------------------------------------------------

  describe("invalid env var values", () => {
    test("ignores non-numeric values and uses default", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "abc";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(20);
    });

    test("ignores zero values", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "0";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(20);
    });

    test("ignores negative values", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "-5";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(20);
    });

    test("ignores fractional values like 3.5", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "3.5";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(20);
    });

    test("ignores empty string", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(20);
    });

    test("ignores whitespace-only values", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "  ";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(20);
    });

    test("ignores values with trailing text", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "10px";
      const limits = resolveLimits();

      expect(limits.maxContextImages).toBe(20);
    });

    test("logs warning for invalid env var values", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "bad";
      const { log, messages } = createTestLogger();

      resolveLimits(undefined, log);

      expect(messages.length).toBe(1);
      expect(messages[0]!.level).toBe("warn");
      expect(messages[0]!.message).toContain("MEDIA_GUARD_MAX_CONTEXT_IMAGES");
      expect(messages[0]!.message).toContain("bad");
    });

    test("does not log when env var is valid", () => {
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = "10";
      const { log, messages } = createTestLogger();

      resolveLimits(undefined, log);

      // No warnings for valid values
      const warnings = messages.filter((m) => m.level === "warn");
      expect(warnings.length).toBe(0);
    });

    test("does not log when no env vars are set", () => {
      const { log, messages } = createTestLogger();

      resolveLimits(undefined, log);

      expect(messages.length).toBe(0);
    });

    test("accepts values with leading/trailing whitespace that parseInt handles", () => {
      // parseInt(" 10 ", 10) returns 10, but " 10 ".trim() !== "10"
      // Our validation requires exact match after parsing, so " 10 " should be rejected
      process.env.MEDIA_GUARD_MAX_CONTEXT_IMAGES = " 10 ";
      const limits = resolveLimits();

      // The parsePositiveInt function does `value.trim() !== String(parsed)` check
      // " 10 ".trim() === "10" and String(10) === "10" — so this should pass
      expect(limits.maxContextImages).toBe(10);
    });
  });
});
