/**
 * Claude tokenizer — approximate token counting using Anthropic's published BPE vocabulary.
 *
 * Pure implementation of byte-pair encoding with zero runtime dependencies.
 * Uses Claude's BPE ranks from `@anthropic-ai/tokenizer` v0.0.4 (July 2023),
 * bundled as `claude-bpe.json`. The vocabulary may not exactly match current
 * Claude models but is significantly more accurate than character-based heuristics.
 *
 * Token counts produced here are used for display only — no enforcement depends
 * on them. All limit enforcement uses image dimensions, byte sizes, and counts.
 *
 * The rank table and regex are parsed lazily on first use and cached for the
 * session lifetime. The vocabulary file is ~680KB and parsed once.
 */

import claudeVocab from "./claude-bpe.json";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface BPETokenizer {
  /** Rank lookup: comma-joined byte sequence -> merge rank */
  rankMap: Map<string, number>;
  /** Regex to split text into chunks before BPE */
  pattern: RegExp;
  /** Cached regex for splitting on special tokens (null if no special tokens) */
  specialTokenPattern: RegExp | null;
}

// ---------------------------------------------------------------------------
// Rank table parsing
// ---------------------------------------------------------------------------

/**
 * Parse the `bpe_ranks` string from the vocabulary file into a Map.
 *
 * Format: one or more newline-separated lines, each structured as:
 *   `<marker> <offset> <base64_token_1> <base64_token_2> ...`
 *
 * Each base64 token decodes to a byte sequence. Its rank is `offset + index`.
 * The Map key is the byte values joined by commas (e.g. "72,101,108").
 */
function parseRanks(bpeRanksStr: string): Map<string, number> {
  const rankMap = new Map<string, number>();
  const lines = bpeRanksStr.split("\n").filter(Boolean);

  for (const line of lines) {
    const parts = line.split(" ");
    // parts[0] is the marker (e.g. "!"), parts[1] is the offset
    const offset = Number.parseInt(parts[1]!, 10);

    for (let i = 2; i < parts.length; i++) {
      const bytes = Buffer.from(parts[i]!, "base64");
      const key = Array.from(bytes).join(",");
      rankMap.set(key, offset + (i - 2));
    }
  }

  return rankMap;
}

// ---------------------------------------------------------------------------
// Core BPE algorithm
// ---------------------------------------------------------------------------

/**
 * Find the minimum-rank adjacent pair and return its index and rank.
 * Returns null if no mergeable pair exists.
 */
function findMinPair(
  piece: Uint8Array,
  parts: Array<{ start: number; end: number }>,
  rankMap: Map<string, number>,
): { rank: number; index: number } | null {
  let best: { rank: number; index: number } | null = null;

  for (let i = 0; i < parts.length - 1; i++) {
    const slice = Array.from(
      piece.subarray(parts[i]!.start, parts[i + 1]!.end),
    ).join(",");
    const rank = rankMap.get(slice);
    if (rank != null && (best == null || rank < best.rank)) {
      best = { rank, index: i };
    }
  }

  return best;
}

/**
 * Run the BPE merge loop on a single chunk's byte representation.
 *
 * Returns the number of tokens the chunk encodes to. We only need the count,
 * not the actual token IDs, so this is simpler than a full encode.
 */
function bpeCountTokens(
  piece: Uint8Array,
  rankMap: Map<string, number>,
): number {
  if (piece.length === 0) return 0;
  if (piece.length === 1) return 1;

  // Check if the whole piece is a single known token
  const wholeKey = Array.from(piece).join(",");
  if (rankMap.has(wholeKey)) return 1;

  // Initialize: each byte is its own segment
  const parts: Array<{ start: number; end: number }> = Array.from(
    { length: piece.length },
    (_, i) => ({ start: i, end: i + 1 }),
  );

  // Iteratively merge the lowest-rank adjacent pair
  while (parts.length > 1) {
    const best = findMinPair(piece, parts, rankMap);
    if (best == null) break;

    // Merge: extend parts[index] to cover parts[index+1], then remove parts[index+1]
    parts[best.index] = {
      start: parts[best.index]!.start,
      end: parts[best.index + 1]!.end,
    };
    parts.splice(best.index + 1, 1);
  }

  return parts.length;
}

// ---------------------------------------------------------------------------
// Tokenizer initialization (lazy singleton)
// ---------------------------------------------------------------------------

let cached: BPETokenizer | null = null;

function getTokenizer(): BPETokenizer {
  if (cached) return cached;

  const rankMap = parseRanks(claudeVocab.bpe_ranks);

  // The pat_str from claude-bpe.json uses Python regex syntax.
  // JavaScript's RegExp supports the same Unicode property escapes (\p{L}, \p{N})
  // when the 'u' flag is set, so no translation is needed for this vocabulary.
  const pattern = new RegExp(claudeVocab.pat_str, "ug");

  const specialTokens = claudeVocab.special_tokens as Record<string, number>;
  const specialKeys = Object.keys(specialTokens);
  const specialTokenPattern =
    specialKeys.length > 0 ? specialTokenRegex(specialKeys) : null;

  cached = {
    rankMap,
    pattern,
    specialTokenPattern,
  };

  return cached;
}

// ---------------------------------------------------------------------------
// Special token handling
// ---------------------------------------------------------------------------

/**
 * Build a regex that matches any of the special token strings.
 */
function specialTokenRegex(tokens: string[]): RegExp {
  const escaped = tokens.map((t) =>
    t.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&"),
  );
  return new RegExp(escaped.join("|"), "g");
}

/**
 * Split text around special tokens, returning alternating segments of
 * [normal_text, special_token, normal_text, ...]. Special token entries
 * are marked so we can count them as 1 token each.
 */
function splitOnSpecialTokens(
  text: string,
  specialPattern: RegExp | null,
): Array<{ text: string; isSpecial: boolean }> {
  if (specialPattern == null) return [{ text, isSpecial: false }];

  const segments: Array<{ text: string; isSpecial: boolean }> = [];
  let lastIndex = 0;

  for (const match of text.matchAll(specialPattern)) {
    if (match.index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, match.index), isSpecial: false });
    }
    segments.push({ text: match[0], isSpecial: true });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), isSpecial: false });
  }

  return segments;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();

/**
 * Count tokens in a text string using Claude's exact tokenizer.
 *
 * Normalizes text to NFKC (matching Anthropic's implementation) before
 * encoding to ensure consistent token counts.
 */
export function countTokens(text: string): number {
  if (!text) return 0;

  const tokenizer = getTokenizer();
  // NFKC normalization matches Anthropic's tokenizer — ensures equivalent Unicode
  // representations (e.g., "fi" ligature -> "fi") produce identical token counts.
  const normalized = text.normalize("NFKC");
  const segments = splitOnSpecialTokens(normalized, tokenizer.specialTokenPattern);

  let count = 0;

  for (const segment of segments) {
    if (segment.isSpecial) {
      count += 1;
      continue;
    }

    // Reset regex state for each segment (RegExp with 'g' flag is stateful)
    tokenizer.pattern.lastIndex = 0;

    for (const match of segment.text.matchAll(tokenizer.pattern)) {
      const piece = textEncoder.encode(match[0]);
      count += bpeCountTokens(piece, tokenizer.rankMap);
    }
  }

  return count;
}
