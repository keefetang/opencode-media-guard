# Changelog

All notable changes to this project will be documented in this file.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)

## [0.2.1] — 2026-05-16

### Added
- 108 tests across 3 files (provider-limits, image-utils, media-protection)
- CI and publish workflows now run `bun test`

### Changed
- Updated devDeps: bun-types ^1.3.14, typescript ^6.0.3
- Standardized .gitignore, switched lockfile from package-lock.json to bun.lock
- AGENTS.md references shared plugin SDK doc

## [0.2.0] - 2026-05-16

### Changed
- **Replaced BPE tokenizer with chars/4 heuristic** — removed `tokenizer.ts` (242 lines) and `claude-bpe.json` (680KB). Token counts are display-only; the heuristic is comparably accurate for this purpose. Drops 93% of package size.
- **Extracted closure state into MediaGuard class** — `createMediaProtection` now instantiates a class instead of closing over mutable variables. Hook handlers are arrow-function properties (preserving `this` binding). Stateless helpers remain module-level functions. Prepares the codebase for automated testing.
- **Removed WeakMap token cache** — was producing 0 cache hits (OpenCode creates fresh objects per hook call). With chars/4, caching is unnecessary.
- **Updated `@opencode-ai/plugin`** from `^1.4.3` to `^1.15.0`

### Removed
- `src/tokenizer.ts` — BPE tokenizer implementation
- `src/claude-bpe.json` — Claude's BPE vocabulary file (680KB)

## [0.1.2] - 2026-04-12

### Fixed
- **Off-by-one in multi-image dimension threshold** — the 21st image was incorrectly checked against the lenient 8000px single-image limit instead of the correct 2000px multi-image limit. Fixed by changing `> 20` to `>= 20` (since `sessionImageCount` is pre-increment at check time).
- **Stateful module-level regex** — `DATA_URL_REGEX` with the `/g` flag was declared at module scope, making `lastIndex` a shared hazard across calls. Moved inside `findDataUrlsInString` as a local variable, eliminating the shared state.
- **Unhelpful log on unknown-dimension block** — when an image's dimensions couldn't be read, the block log omitted the image's byte size, making it impossible to diagnose why a small valid image was blocked. Log now includes the estimated byte size.

## [0.1.1] - 2026-03-20

### Changed
- Default context window size updated to 1,000,000 tokens (1M) to match Claude's current context window

## [0.1.0] - 2026-03-15

### Added
- Initial release
- Hard enforcement of Anthropic image API limits: per-image dimensions (8000px / 2000px for >20 images), per-image byte size (5MB), and session image budget (20 images)
- Blocked images saved to `~/opencode-media-guard/` so nothing is lost
- Image budget and context usage injected into system prompt every turn
- `media_guard_compact` tool to reset the image budget and trigger context compaction
- Graceful degradation — core enforcement uses the stable `tool.execute.after` hook; budget display uses experimental hooks and degrades if they change
