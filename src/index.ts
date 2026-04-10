import type { Plugin } from "@opencode-ai/plugin";

import { createMediaProtection } from "./media-protection.js";
import { resolveLimits } from "./provider-limits.js";

/**
 * OpenCode Media Guard plugin.
 *
 * Enforces Anthropic's image API limits — dimensions, byte size, and count —
 * by intercepting tool results and blocking oversized or over-budget images
 * before they enter the session context. Provides context usage tracking
 * and a compact tool for budget recovery.
 */
export const MediaGuardPlugin: Plugin = async (ctx) => {
  // Resolve provider limits once at init — env vars are read here, not per-call
  const log = (level: "debug" | "info" | "warn" | "error", message: string) => {
    void ctx.client.app.log({ body: { service: "media-guard", level, message } });
  };
  const limits = resolveLimits(undefined, log);

  const media = createMediaProtection(ctx, limits);

  return {
    ...media.hooks,
    event: media.event,
    tool: media.tools,
  };
};

export default MediaGuardPlugin;
