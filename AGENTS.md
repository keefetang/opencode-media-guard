# AGENTS.md -- opencode-media-guard

## What This Is

An OpenCode plugin that enforces Anthropic's image API limits (dimensions, byte size, count) by intercepting tool results and blocking oversized or over-budget images before they enter the session context. Provides approximate context usage tracking and a compact tool for budget recovery.

## Architecture

`MediaGuard` class (`media-protection.ts`) encapsulates session state and implements five plugin hooks as arrow-function properties (preserving `this` binding when destructured into the hooks object). One custom tool and one event handler are also class members. Stateless helpers (image processing, file saving, limit checking) remain module-level functions. Shared utilities handle dimension extraction (`image-utils.ts`) and limit resolution (`provider-limits.ts`).

Entry point: `src/index.ts` exports a plugin function that resolves limits once and instantiates `MediaGuard` via the `createMediaProtection` factory.

## Source Files

| File | Lines | Purpose |
|------|-------|---------|
| `src/index.ts` | ~30 | Plugin entry point -- resolves limits, wires hooks/tools/events |
| `src/media-protection.ts` | ~810 | MediaGuard class (layers 1-5, compact tool, event handler) + stateless helpers |
| `src/image-utils.ts` | ~140 | Dimension extraction from base64 data URLs via `image-size` |
| `src/provider-limits.ts` | ~130 | Anthropic limits, env var overrides, `ResolvedLimits` and `LogFn` types |

## Plugin Hooks

| Hook | Layer | Purpose |
|------|-------|---------|
| `tool.execute.before` | 1 | Log screenshot tool activity (debug only) |
| `tool.execute.after` | 2 | Hard-block oversized/over-budget/over-size images, save to disk, replace inline |
| `experimental.chat.messages.transform` | 3 | Count all images (including user-attached) and text tokens (read-only scan) |
| `experimental.session.compacting` | 4 | Inject guidance so screenshot observations survive compaction |
| `experimental.chat.system.transform` | 5 | Inject image budget + context usage into system prompt |

### Custom Tools

| Tool | Purpose |
|------|---------|
| `media_guard_compact` | Reset image budget counter, schedule deferred compaction via session.idle |

### Event Handler

Listens for `session.idle` events. When the compact tool has been called, fires `session.summarize()` after the model finishes responding -- avoids the deadlock from calling summarize inside a tool.

## Conventions

- Pure JS only -- zero native dependencies. Runtime deps: `@opencode-ai/plugin`, `image-size`
- Source ships as `.ts` -- Bun transpiles natively, no build step
- Anthropic limits as defaults, env var overrides for emergency changes
- Use `image-size` for dimensions. Decode only first ~8KB of base64 (header-only). JPEG fallback to full decode if header fails.
- Oversized/blocked images saved to `~/opencode-media-guard/media-guard-<timestamp>-<random>-<tool>.<ext>`
- Never silently swallow errors. All hooks wrapped in try/catch. Use `client.app.log()` for diagnostics.
- Layer 2 modifications persist (tool.execute.after supports mutation). Layer 3 is read-only (platform limitation).
- Token counting uses chars/4 heuristic (display-only). No enforcement depends on token counts.
- `sessionImageCount` only increases via Layer 3 sync (never decreases). Only the compact tool resets it.
- Dimension threshold uses `>=` (greater than or equal) for the multi-image 2000px limit. Since `sessionImageCount` is pre-increment at check time, `>= 20` correctly applies the stricter limit to the 21st image (when count is still 20).
- Pending compactions tracked via `Set<string>` to handle concurrent sessions.

## Testing

Manual testing with Chrome DevTools screenshots:

```
opencode --print-logs --log-level DEBUG
```

1. Take a viewport screenshot -- should pass through, token count logged
2. Set `MEDIA_GUARD_MAX_CONTEXT_IMAGES=2` and take 3 screenshots -- 3rd should be hard-blocked with placeholder
3. Check system prompt shows Media Guard budget status (INFO/WARNING/CRITICAL)
4. Call `media_guard_compact` -- should reset counter
5. Take another screenshot after compact -- should pass through
6. For oversized images: emulate a high-DPR viewport (e.g., `1500x500x6` = 9000px wide) to trigger dimension block

## Git Conventions

- **Always confirm with the user before pushing to remote.** No autonomous pushes.
- **Squash related commits before pushing** when possible — keep the history clean and meaningful.
- **Force push is allowed** for the repo admin but should be used deliberately (e.g., squashing before push, not after).
- **CI:** `tsc --noEmit` runs on every push to main and on PRs. Auto-publish to npm on version tags (`v*`).
- **Dependabot:** Patch/minor PRs can be merged if CI passes. Major version bumps should be tested locally first.
- **Releasing:** See `RELEASING.md` (local, gitignored) for the full tag-and-publish workflow.

## Known Platform Limitations

- `experimental.chat.messages.transform`: fires but mutations are NOT applied by OpenCode. Used read-only for image/token counting.
- `experimental.chat.system.transform`: undocumented but confirmed working.
- `session.summarize()` deadlocks when called synchronously from a tool. Workaround: deferred via `session.idle`.
- Chrome DevTools MCP fullPage screenshots of very long pages save to a temp file -- image data never reaches plugin hooks.
- WeakMap token cache produced 0 hits (OpenCode creates fresh objects per hook call). Removed in v0.2.0; replaced tokenizer with chars/4 heuristic.

See `~/.config/opencode/context/opencode-plugins.md` for SDK reference and cross-plugin conventions.
