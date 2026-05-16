import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

import { tool, type Hooks, type PluginInput, type ToolContext, type ToolDefinition } from "@opencode-ai/plugin";
import type { FilePart, Part, ToolPart } from "@opencode-ai/sdk";

import {
  extractBase64FromDataUrl,
  base64ToBuffer,
  getImageDimensions,
  isOversized,
  MAX_FULL_DECODE_BASE64_CHARS,
  type ImageDimensions,
} from "./image-utils.js";
import type { ResolvedLimits, LogFn } from "./provider-limits.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Tool name substrings that identify screenshot-producing tools. */
const SCREENSHOT_TOOL_PATTERNS: readonly string[] = [
  "screenshot",
  "take_screenshot",
  "chrome-devtools_take_screenshot",
  "xcodebuildmcp_screenshot",
];

// ---------------------------------------------------------------------------
// Helper types — structural shapes for hook parameters that extend the
// published @opencode-ai/plugin types at runtime.
// ---------------------------------------------------------------------------

/**
 * Extended output for `tool.execute.after`. The published Hooks type omits
 * `attachments`, but the runtime object includes it when tools produce file
 * attachments (confirmed in anchor.md — resolveTools in prompt.ts).
 */
interface ToolAfterOutput {
  title: string;
  output: string;
  metadata: unknown;
  attachments?: FilePart[];
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * Estimate token count from text length.
 * Uses the standard chars/4 heuristic — comparably accurate to a full BPE
 * tokenizer for display purposes. Token counts are never used for enforcement.
 */
function estimateTokens(text: string): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

/**
 * Estimate token cost for an image from pre-extracted dimensions.
 * Uses Anthropic's formula: `(width × height) / 750`.
 * Returns 0 if dimensions are unavailable.
 */
function imageTokensFromDims(dims: ImageDimensions | null): number {
  if (!dims) return 0;
  return Math.ceil((dims.width * dims.height) / 750);
}

/** Check whether `toolName` matches any known screenshot tool pattern. */
function isScreenshotTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return SCREENSHOT_TOOL_PATTERNS.some((pattern) => lower.includes(pattern));
}

/** Format current time as `YYYY-MM-DD-HHmmss`. */
function formatTimestamp(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return [
    now.getFullYear(),
    "-",
    pad(now.getMonth() + 1),
    "-",
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
}

/** Allowlist of known image MIME subtypes → file extensions. */
const KNOWN_EXTENSIONS: Record<string, string> = {
  jpeg: "jpg",
  png: "png",
  gif: "gif",
  webp: "webp",
  svg: "svg", // from svg+xml
  bmp: "bmp",
  tiff: "tiff",
  ico: "ico",
};

/** Map an image MIME type to a safe file extension via allowlist. */
function mimeToExtension(mimeType: string): string {
  const sub = mimeType.split("/")[1] ?? "";
  // Handle compound subtypes like svg+xml
  const base = sub.split("+")[0] ?? "";
  return KNOWN_EXTENSIONS[base] ?? "png";
}

/**
 * Find all `data:image/…;base64,…` data URLs in a string.
 * Returns matches with their start/end offsets so callers can splice.
 *
 * The regex is declared locally to avoid shared `/g` state across concurrent
 * calls — a module-level stateful regex with `lastIndex` would be a concurrency
 * hazard if an `await` were ever introduced inside this function.
 */
function findDataUrlsInString(
  text: string,
): Array<{ dataUrl: string; startIndex: number; endIndex: number }> {
  const results: Array<{ dataUrl: string; startIndex: number; endIndex: number }> = [];
  const dataUrlRegex = /data:image\/[a-zA-Z0-9.+_-]+;base64,[A-Za-z0-9+/=]+/g;
  let match: RegExpExecArray | null;
  while ((match = dataUrlRegex.exec(text)) !== null) {
    results.push({
      dataUrl: match[0],
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    });
  }
  return results;
}

/**
 * Sanitize a tool name for use in filenames. Truncated to 50 chars to keep
 * the full filename (prefix + timestamp + random + tool + extension) well
 * under the 255-byte filesystem name limit.
 */
function sanitizeToolName(toolName: string): string {
  return toolName.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50).replace(/-$/, "");
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Return shape of `createMediaProtection` — hooks for the plugin system, tools for the tool registry. */
export interface MediaProtectionResult {
  hooks: Pick<
    Hooks,
    | "tool.execute.before"
    | "tool.execute.after"
    | "experimental.chat.messages.transform"
    | "experimental.chat.system.transform"
    | "experimental.session.compacting"
  >;
  tools: Record<string, ToolDefinition>;
  /** Event handler for deferred compaction via session.idle. */
  event: NonNullable<Hooks["event"]>;
}

// ---------------------------------------------------------------------------
// MediaGuard class — encapsulates session state and hook handlers
// ---------------------------------------------------------------------------

/**
 * Core media protection logic. Manages session-lifetime state (image counts,
 * token estimates, pending compactions) and exposes hook handlers as methods.
 *
 * Stateless helpers (`checkImageLimits`, `processOversizedImage`, etc.) remain
 * module-level functions — they receive state via parameters, not `this`.
 */
class MediaGuard {
  /** Running count of images that have passed through Layer 2 in this session. */
  sessionImageCount = 0;

  /** Cumulative estimated image tokens in this session. */
  sessionImageTokens = 0;

  /** Total estimated text tokens from last Layer 3 scan (updated every API call). */
  sessionTextTokens = 0;

  /** Session IDs awaiting deferred compaction. The event handler fires compaction when a matching session goes idle. */
  readonly pendingCompactions = new Set<string>();

  /** Assumed context window size for percentage display. Overridable via env. */
  private readonly contextWindowTokens: number;

  constructor(
    private readonly ctx: PluginInput,
    private readonly limits: ResolvedLimits,
    private readonly log: LogFn,
  ) {
    this.contextWindowTokens = limits.maxContextWindowTokens ?? 200_000;
  }

  // -----------------------------------------------------------------------
  // Layer 1: Awareness — log screenshot tool activity
  // -----------------------------------------------------------------------
  readonly toolExecuteBefore: NonNullable<Hooks["tool.execute.before"]> = async (input, _output) => {
    if (!isScreenshotTool(input.tool)) return;

    const args = _output.args as Record<string, unknown> | undefined;
    if (args?.["fullPage"] === true) {
      this.log("info", `Full-page screenshot requested via ${input.tool} — will be processed by capture detection.`);
    }
  };

  // -----------------------------------------------------------------------
  // Layer 2: Capture Detection — save oversized images to disk, replace inline
  // -----------------------------------------------------------------------
  readonly toolExecuteAfter: NonNullable<Hooks["tool.execute.after"]> = async (input, output) => {
    // Widen to our extended type — runtime object may include attachments
    const extOutput = output as ToolAfterOutput;

    // 2a. Check the text output for data URLs
    if (extOutput.output && extOutput.output.includes("data:image")) {
      const found = findDataUrlsInString(extOutput.output);
      // Process in reverse order so indices stay valid when we splice
      for (let i = found.length - 1; i >= 0; i--) {
        const match = found[i];
        if (!match) continue;

        // Budget + byte-size check — cheaper than dimension extraction
        const limitBlock = await checkImageLimits(
          match.dataUrl,
          input.tool,
          this.sessionImageCount,
          this.limits,
          this.log,
        );
        if (limitBlock !== null) {
          // Blocked — do NOT increment sessionImageCount
          extOutput.output =
            extOutput.output.slice(0, match.startIndex) +
            limitBlock +
            extOutput.output.slice(match.endIndex);
          continue;
        }

        // Dimension check — use stricter limit when at or above multi-image threshold.
        // >= because sessionImageCount has not yet been incremented for this image —
        // when the 21st image arrives, sessionImageCount is still 20, so >= 20 correctly
        // applies the stricter 2000px multi-image limit to that image.
        const dimLimit2a = this.sessionImageCount >= this.limits.multiThreshold
          ? this.limits.maxDimensionMulti
          : this.limits.maxDimensionSingle;
        const result2a = await processOversizedImage(
          match.dataUrl,
          input.tool,
          dimLimit2a,
          this.log,
        );
        if (result2a.replacement !== null) {
          extOutput.output =
            extOutput.output.slice(0, match.startIndex) +
            result2a.replacement +
            extOutput.output.slice(match.endIndex);
        } else {
          this.sessionImageCount++;
          const tokens = imageTokensFromDims(result2a.dims);
          this.sessionImageTokens += tokens;
          this.log("info", `Image passed through in tool output (${this.sessionImageCount} total, ~${tokens} tokens, ~${this.sessionImageTokens} cumulative).`);
        }
      }
    }

    // 2b. Check attachments for data URL images
    if (Array.isArray(extOutput.attachments)) {
      for (const attachment of extOutput.attachments) {
        if (attachment.url?.startsWith("data:image")) {
          // Budget + byte-size check — cheaper than dimension extraction
          const limitBlock = await checkImageLimits(
            attachment.url,
            input.tool,
            this.sessionImageCount,
            this.limits,
            this.log,
          );
          if (limitBlock !== null) {
            // Blocked — do NOT increment sessionImageCount
            attachment.url = limitBlock;
            continue;
          }

          // Dimension check — use stricter limit when at or above multi-image threshold
          const dimLimit2b = this.sessionImageCount >= this.limits.multiThreshold
            ? this.limits.maxDimensionMulti
            : this.limits.maxDimensionSingle;
          const result2b = await processOversizedImage(
            attachment.url,
            input.tool,
            dimLimit2b,
            this.log,
          );
          if (result2b.replacement !== null) {
            attachment.url = result2b.replacement;
          } else {
            this.sessionImageCount++;
            const tokens = imageTokensFromDims(result2b.dims);
            this.sessionImageTokens += tokens;
            this.log("info", `Image passed through in attachment (${this.sessionImageCount} total, ~${tokens} tokens, ~${this.sessionImageTokens} cumulative).`);
          }
        }
      }
    }

    // 2c. Check for MCP-style content array.
    // MCP tools return { content: [{ type: "image", data: "base64...", mimeType: "image/png" }] }
    // instead of { output, attachments }. This hook fires BEFORE OpenCode normalizes the
    // MCP result into its internal format, so mutating content[] here prevents the
    // oversized image from ever entering session storage.
    const outputRecord = output as Record<string, unknown>;
    if (Array.isArray(outputRecord.content)) {
      const content = outputRecord.content as Array<Record<string, unknown>>;
      for (let i = 0; i < content.length; i++) {
        const item = content[i];
        if (!item || item.type !== "image" || typeof item.data !== "string" || typeof item.mimeType !== "string") {
          continue;
        }
        this.log("info", `MCP image content detected in ${input.tool} — checking limits.`);

        // Construct data URL once — reused for both limit checks and dimension processing.
        const dataUrl = `data:${item.mimeType};base64,${item.data}`;

        // Budget + byte-size check — cheaper than dimension extraction
        const limitBlock = await checkImageLimits(
          dataUrl,
          input.tool,
          this.sessionImageCount,
          this.limits,
          this.log,
        );
        if (limitBlock !== null) {
          // Blocked — do NOT increment sessionImageCount
          content[i] = { type: "text", text: limitBlock };
          continue;
        }

        // Dimension check — use stricter limit when at or above multi-image threshold.
        // >= because sessionImageCount is pre-increment — the 21st image arrives
        // when sessionImageCount is still 20, so >= 20 correctly applies the stricter limit.
        const dimLimit = this.sessionImageCount >= this.limits.multiThreshold
          ? this.limits.maxDimensionMulti
          : this.limits.maxDimensionSingle;
        const result2c = await processOversizedImage(
          dataUrl,
          input.tool,
          dimLimit,
          this.log,
        );
        if (result2c.replacement !== null) {
          // Replace image content item with text content item.
          // This mutation happens BEFORE OpenCode normalizes the MCP result,
          // so the text item gets stored instead of the oversized image.
          content[i] = { type: "text", text: result2c.replacement };
        } else {
          // Image passed through — increment session counter
          this.sessionImageCount++;
          const tokens = imageTokensFromDims(result2c.dims);
          this.sessionImageTokens += tokens;
          this.log("info", `Image passed through (${this.sessionImageCount} total, ~${tokens} tokens, ~${this.sessionImageTokens} cumulative).`);
        }
      }
    }

    // 2d. Append budget warning when a screenshot passes through and budget is low.
    // At 0 remaining: no warning needed — images are already hard-blocked by checkImageLimits.
    // At ≤3 remaining: warn so the model can plan ahead.
    if (isScreenshotTool(input.tool) && this.sessionImageCount > 0) {
      const remaining = this.limits.maxContextImages - this.sessionImageCount;
      if (remaining > 0 && remaining <= 3) {
        extOutput.output += `\n\n⚠️ Media Guard: ${remaining} image${remaining === 1 ? '' : 's'} remaining in budget (${this.sessionImageCount}/${this.limits.maxContextImages}). Let the user know that compaction will be needed soon if more screenshots are taken.`;
      }
    }
  };

  // -----------------------------------------------------------------------
  // Layer 3: Context Scanning — count images and text tokens across all messages
  // -----------------------------------------------------------------------
  //
  // Note: This hook (`experimental.chat.messages.transform`) fires before every
  // API call and sees ALL messages including user-attached images. We use it for
  // two purposes:
  //
  // 1. Sync sessionImageCount to include user-attached images (Layer 2 only
  //    counts tool-produced images). This keeps the budget accurate.
  // 2. Count text tokens across all messages for context usage display in Layer 5.
  //
  // We intentionally do NOT attempt to mutate messages here. Testing confirmed
  // that OpenCode does not apply mutations from this hook to the API payload.
  // All enforcement happens in Layer 2 (tool.execute.after) which does support
  // mutations.
  // -----------------------------------------------------------------------
  readonly chatMessagesTransform: NonNullable<Hooks["experimental.chat.messages.transform"]> =
    async (_input, output) => {
    try {
      let imageCount = 0;
      let textTokensThisScan = 0;

      for (const msg of output.messages) {
        if (!msg) continue;

        for (const part of msg.parts) {
          if (!part) continue;

          // Count file parts with image data URLs (user-attached images)
          if (part.type === "file" && part.url?.startsWith("data:image")) {
            imageCount++;
          }

          // Count tool parts — images in attachments + text tokens in output
          if (part.type === "tool") {
            const toolPart = part as ToolPart;
            if (toolPart.state.status === "completed") {
              const completed = toolPart.state;
              if (completed.output) {
                textTokensThisScan += estimateTokens(completed.output);
              }
              if (Array.isArray(completed.attachments)) {
                for (const att of completed.attachments) {
                  if (att?.url?.startsWith("data:image")) {
                    imageCount++;
                  }
                }
              }
            }
          }

          // Count text tokens in text parts
          if (part.type === "text") {
            const textPart = part as Extract<Part, { type: "text" }>;
            if (textPart.text) {
              textTokensThisScan += estimateTokens(textPart.text);
            }
          }
        }
      }

      // Sync image count upward only — includes user-attached images that Layer 2 never saw.
      // Never decrease: the budget is session-lifetime, not "currently in context."
      // After compaction removes old messages, Layer 3 sees fewer images, but the
      // budget shouldn't silently refill — only the compact tool resets the counter.
      if (imageCount > this.sessionImageCount) {
        this.log("info", `Context scan: image count ${this.sessionImageCount} → ${imageCount} (includes user-attached images).`);
        this.sessionImageCount = imageCount;
      }
      this.sessionTextTokens = textTokensThisScan;

      this.log("debug", `Context scan: ${imageCount} images, ~${textTokensThisScan} text tokens.`);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log("error", `Context scan failed: ${errMsg}. Token counts may be stale.`);
    }
    };

  // -----------------------------------------------------------------------
  // Layer 4: Compaction Enhancement — inject context for better summaries
  // -----------------------------------------------------------------------
  readonly sessionCompacting: NonNullable<Hooks["experimental.session.compacting"]> = async (_input, output) => {
    output.context.push(
      `## Media Context
This session contained screenshots and images that were managed by the media-guard plugin.
When summarizing, preserve:
- What screenshots were taken and what they showed
- Any visual observations or findings from screenshots
- The state of any UI being debugged or inspected
Do not reference specific image data — it will not survive compaction.`,
    );
  };

  // -----------------------------------------------------------------------
  // Layer 5: System Prompt Injection — inform the model about image budget
  // -----------------------------------------------------------------------
  readonly chatSystemTransform: NonNullable<Hooks["experimental.chat.system.transform"]> = async (_input, output) => {
    try {
      if (this.sessionImageCount === 0) return;
      if (!output.system) return; // Guard against unexpected hook shape

      const remaining = Math.max(0, this.limits.maxContextImages - this.sessionImageCount);
      const warningLevel =
        remaining === 0 ? "CRITICAL" :
        remaining <= 3 ? "WARNING" :
        "INFO";

      let guidance: string;
      if (remaining === 0) {
        guidance = `You have used all ${this.limits.maxContextImages} of your image budget. New screenshots are being saved to disk but blocked from context. **Before taking action, explain to the user:** the session can be compacted to free up image capacity. This replaces the full conversation history with a shorter summary — key findings and observations are preserved, but the exact back-and-forth and old image data are removed. Ask if they'd like to proceed. Only call media_guard_compact if they agree.`;
      } else if (remaining <= 3) {
        guidance = `You are approaching the image budget. **Inform the user** that ${remaining} image${remaining === 1 ? ' remains' : 's remain'} before new screenshots will be blocked. To free up capacity, the session can be compacted — this replaces the full conversation history with a shorter summary and removes old image data. The user's key findings and observations are preserved, but the exact back-and-forth is lost. Let the user decide whether to keep going or compact now.`;
      } else {
        guidance = `Image budget is healthy. No action needed.`;
      }

      const totalTokens = this.sessionImageTokens + this.sessionTextTokens;
      const totalPct = this.contextWindowTokens > 0
        ? ((totalTokens / this.contextWindowTokens) * 100).toFixed(1)
        : "?";
      const imagePct = this.contextWindowTokens > 0
        ? ((this.sessionImageTokens / this.contextWindowTokens) * 100).toFixed(1)
        : "?";

      output.system.push(
        `## Media Guard [${warningLevel}]
Images in session: ${this.sessionImageCount}/${this.limits.maxContextImages} (${remaining} remaining)
Context usage: ~${totalTokens.toLocaleString()}/${(this.contextWindowTokens / 1000).toFixed(0)}K tokens (${totalPct}%) — images: ~${this.sessionImageTokens.toLocaleString()} (${imagePct}%), text: ~${this.sessionTextTokens.toLocaleString()}
${guidance}`,
      );
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log("error", `System prompt injection failed: ${errMsg}`);
    }
  };

  // -----------------------------------------------------------------------
  // Compact tool — triggers session compaction and resets image counter
  // -----------------------------------------------------------------------
  createCompactTool(): ToolDefinition {
    return tool({
      description:
        "Free up image capacity by resetting the budget and compacting the session. Only call after explaining to the user that compaction will summarize the conversation and remove old images.",
      args: {},
      execute: async (_args: Record<string, never>, context: ToolContext): Promise<string> => {
        const previousCount = this.sessionImageCount;
        this.sessionImageCount = 0;
        this.sessionImageTokens = 0;
        // Note: sessionTextTokens is NOT reset here — Layer 3 will re-scan
        // on the next API call and set the correct value. Resetting it would
        // cause the system prompt to show 0 text tokens for one turn.

        // Schedule deferred compaction — will fire when the session goes idle
        // (after this tool returns and the model finishes its response).
        this.pendingCompactions.add(context.sessionID);
        this.log("info", `Image counter reset from ${previousCount} to 0. Compaction scheduled for session ${context.sessionID}.`);

        return [
          `Image budget freed (was ${previousCount}/${this.limits.maxContextImages} images used, now 0/${this.limits.maxContextImages}).`,
          "",
          "The session will be automatically compacted after this response — the conversation will be",
          "summarized and old images removed. Key observations from screenshots will be preserved.",
          "New screenshots will work normally again.",
        ].join("\n");
      },
    });
  }

  // -----------------------------------------------------------------------
  // Event handler: Deferred compaction
  // -----------------------------------------------------------------------
  // When the compact tool is called, it sets pendingCompactionSessionID.
  // When the session goes idle (model finished responding, tool calls done),
  // this handler triggers session.summarize() to actually compact the session.
  // This avoids the deadlock from calling summarize() inside a tool.
  readonly eventHandler: NonNullable<Hooks["event"]> = async (input) => {
    if (input.event.type !== "session.idle") return;
    const sessionID = input.event.properties.sessionID;
    if (!this.pendingCompactions.has(sessionID)) return;

    // Clear before async work — if summarize() fails or hangs, we don't want
    // every future idle event to retry the failed compaction indefinitely.
    this.pendingCompactions.delete(sessionID);

    try {
      // Resolve model from config for the summarize API
      const configResult = await this.ctx.client.config.get();
      const modelStr = configResult.data?.model;
      if (!modelStr || !modelStr.includes("/")) {
        this.log("warn", "Deferred compaction: could not resolve model from config. Skipping.");
        return;
      }
      // OpenCode config stores the model as "providerID/modelID" (e.g., "anthropic/claude-opus-4-6").
      // The summarize API requires these as separate parameters.
      const slashIdx = modelStr.indexOf("/");
      const providerID = modelStr.slice(0, slashIdx);
      const modelID = modelStr.slice(slashIdx + 1);

      this.log("info", `Deferred compaction triggered for session ${sessionID} (${providerID}/${modelID}).`);
      const result = await this.ctx.client.session.summarize({
        path: { id: sessionID },
        body: { providerID, modelID },
      });
      if (result.error) {
        this.log("error", `Deferred compaction failed: ${JSON.stringify(result.error)}`);
      } else {
        this.log("info", `Deferred compaction completed for session ${sessionID}.`);
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log("error", `Deferred compaction failed: ${errMsg}`);
    }
  };
}

// ---------------------------------------------------------------------------
// Factory function — public API
// ---------------------------------------------------------------------------

/**
 * Create the media protection hook handlers and tools.
 *
 * @param ctx - Plugin context from the `init` callback.
 * @param limits - Resolved provider limits (call `resolveLimits()` once at init).
 * @returns Hooks for the plugin system and tools for the tool registry.
 */
export function createMediaProtection(
  ctx: PluginInput,
  limits: ResolvedLimits,
): MediaProtectionResult {
  const log: LogFn = (level, message) => {
    void ctx.client.app.log({
      body: { service: "media-guard", level, message },
    });
  };

  const guard = new MediaGuard(ctx, limits, log);

  return {
    hooks: {
      "tool.execute.before": guard.toolExecuteBefore,
      "tool.execute.after": guard.toolExecuteAfter,
      "experimental.chat.messages.transform": guard.chatMessagesTransform,
      "experimental.chat.system.transform": guard.chatSystemTransform,
      "experimental.session.compacting": guard.sessionCompacting,
    },
    tools: {
      media_guard_compact: guard.createCompactTool(),
    },
    event: guard.eventHandler,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Save image data to disk. Returns the file path on success, or `null` on failure.
 *
 * Uses `~/opencode-media-guard/` as the save directory (cross-platform —
 * `~/Desktop` doesn't exist on Linux servers, Docker, or CI).
 *
 * Caps decode size to prevent OOM from giant data URLs.
 */
async function saveImageToDisk(
  dataUrl: string,
  toolName: string,
  log: LogFn,
): Promise<string | null> {
  const parts = extractBase64FromDataUrl(dataUrl);
  if (!parts) return null;

  if (parts.data.length > MAX_FULL_DECODE_BASE64_CHARS) {
    log("warn", `Image data too large to save to disk (${formatBytes(estimateBase64Bytes(dataUrl))}). Skipping save.`);
    return null;
  }

  const ext = mimeToExtension(parts.mimeType);
  const timestamp = formatTimestamp();
  const randomSuffix = crypto.randomBytes(2).toString("hex");
  const safeTool = sanitizeToolName(toolName);
  const fileName = `media-guard-${timestamp}-${randomSuffix}-${safeTool}.${ext}`;
  const saveDir = path.join(os.homedir(), "opencode-media-guard");
  const filePath = path.join(saveDir, fileName);

  try {
    const fullBuffer = base64ToBuffer(parts.data);
    await fs.mkdir(saveDir, { recursive: true });
    await fs.writeFile(filePath, fullBuffer);
    return filePath;
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log("error", `Failed to save image to disk: ${errMsg}`);
    return null;
  }
}

/**
 * Check budget and byte-size limits for an image. Returns a placeholder string
 * if the image should be blocked, or null if it passes.
 *
 * Runs BEFORE dimension checks because budget exhaustion and byte-size violations
 * are O(1) checks on metadata — no image decoding needed. Dimension extraction
 * requires decoding the image header, which is wasted work when the image would
 * be blocked anyway.
 */
async function checkImageLimits(
  dataUrl: string,
  toolName: string,
  sessionImageCount: number,
  limits: ResolvedLimits,
  log: LogFn,
): Promise<string | null> {
  // Check 1: Image budget exhausted
  if (sessionImageCount >= limits.maxContextImages) {
    log("warn", `Image budget exhausted (${sessionImageCount}/${limits.maxContextImages}). Blocking image from ${toolName}.`);
    const savedPath = await saveImageToDisk(dataUrl, toolName, log);
    if (savedPath) {
      return `[Media Guard] Image budget exhausted (${sessionImageCount}/${limits.maxContextImages}). This image was saved to ${savedPath}. Inform the user that the image budget is full and ask if they'd like to compact the session to free capacity. If they agree, use the media_guard_compact tool.`;
    }
    return `[Media Guard] Image budget exhausted (${sessionImageCount}/${limits.maxContextImages}). Image could not be saved to disk. Inform the user that the image budget is full and ask if they'd like to compact the session to free capacity. If they agree, use the media_guard_compact tool.`;
  }

  // Check 2: Per-image byte size
  const imageBytes = estimateBase64Bytes(dataUrl);
  if (imageBytes > limits.maxImageBytes) {
    const sizeMB = (imageBytes / (1024 * 1024)).toFixed(1);
    const limitMB = (limits.maxImageBytes / (1024 * 1024)).toFixed(1);
    log("warn", `Image too large (${sizeMB}MB, limit ${limitMB}MB) from ${toolName}. Blocking.`);
    const savedPath = await saveImageToDisk(dataUrl, toolName, log);
    if (savedPath) {
      return `[Media Guard] Image too large (${sizeMB}MB, limit ${limitMB}MB). Saved to ${savedPath}.`;
    }
    return `[Media Guard] Image too large (${sizeMB}MB, limit ${limitMB}MB). Image could not be saved to disk.`;
  }

  return null; // Passes all checks
}

/** Result from `processOversizedImage` — includes extracted dimensions for token estimation. */
interface ProcessImageResult {
  /** Text placeholder if oversized/unreadable, or `null` if image is safe to pass through. */
  replacement: string | null;
  /** Extracted image dimensions, or `null` if dimensions couldn't be read. */
  dims: ImageDimensions | null;
}

/**
 * Process a single image data URL for Layer 2 (capture-time detection).
 *
 * If oversized or dimensions cannot be extracted: saves to disk and returns
 * a text placeholder. If normal-sized: returns `null` replacement (leave as-is).
 *
 * Always returns extracted dimensions (when available) so callers can compute
 * token cost without a redundant `getImageDimensions` call.
 */
async function processOversizedImage(
  dataUrl: string,
  toolName: string,
  maxDimension: number,
  log: LogFn,
): Promise<ProcessImageResult> {
  const dims = getImageDimensions(dataUrl);

  if (dims === null) {
    // Cannot determine dimensions — treat as potentially oversized to be safe.
    // Include byte size so users can diagnose why a small image was blocked.
    const bytes = estimateBase64Bytes(dataUrl);
    log("warn", `blocked image from ${toolName}: unknown dimensions (estimated ${formatBytes(bytes)} bytes), treating as potentially oversized`);
    const replacement = await saveAndReplace(dataUrl, toolName, null, maxDimension, log);
    return { replacement, dims: null };
  }

  if (!isOversized(dims, maxDimension)) {
    return { replacement: null, dims }; // Safe — leave untouched
  }

  const replacement = await saveAndReplace(dataUrl, toolName, dims, maxDimension, log);
  return { replacement, dims };
}

/**
 * Save the full image to disk and return a text placeholder for dimension violations.
 *
 * The placeholder text reflects whether the disk write actually succeeded,
 * so the user isn't told to open a file that doesn't exist.
 */
async function saveAndReplace(
  dataUrl: string,
  toolName: string,
  dims: ImageDimensions | null,
  maxDimension: number,
  log: LogFn,
): Promise<string> {
  const dimLabel = dims ? `${dims.width}x${dims.height}px` : "unknown dimensions";
  const savedPath = await saveImageToDisk(dataUrl, toolName, log);

  if (savedPath) {
    log("info", `Oversized screenshot (${dimLabel}) saved to ${savedPath}`);
    return `[Media Guard: Screenshot saved to ${savedPath} (${dimLabel}). Excluded from AI context — exceeds ${maxDimension}px API limit. Open the file to view.]`;
  } else {
    return `[Media Guard: Oversized screenshot removed from context (${dimLabel}, exceeds ${maxDimension}px API limit). Could not save to disk.]`;
  }
}

/**
 * Estimate the decoded byte size of a base64 data URL.
 * base64 encodes 3 bytes per 4 characters.
 */
function estimateBase64Bytes(dataUrl: string): number {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex === -1) return 0;
  const base64Length = dataUrl.length - commaIndex - 1;
  return Math.floor((base64Length * 3) / 4);
}

/** Format a byte count for human display (e.g., "32MB"). */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${Math.round(bytes / (1024 * 1024))}MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)}KB`;
  }
  return `${bytes}B`;
}

// ---------------------------------------------------------------------------
// @internal — exported for testing only. Not part of the public API.
// ---------------------------------------------------------------------------

/** @internal */ export { estimateTokens as _estimateTokens };
/** @internal */ export { imageTokensFromDims as _imageTokensFromDims };
/** @internal */ export { isScreenshotTool as _isScreenshotTool };
/** @internal */ export { mimeToExtension as _mimeToExtension };
/** @internal */ export { sanitizeToolName as _sanitizeToolName };
/** @internal */ export { findDataUrlsInString as _findDataUrlsInString };
/** @internal */ export { estimateBase64Bytes as _estimateBase64Bytes };
/** @internal */ export { formatBytes as _formatBytes };
/** @internal */ export { formatTimestamp as _formatTimestamp };
