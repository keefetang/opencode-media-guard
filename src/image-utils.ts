import { imageSize } from "image-size";

/**
 * Number of decoded bytes to extract for header-only dimension inspection.
 * 8192 bytes is enough for PNG (bytes 16-23), WebP (bytes 21-30),
 * and most JPEG SOF markers (usually within 4KB).
 */
const HEADER_DECODE_BYTES = 8192;

/**
 * Maximum decoded byte size for full-buffer operations (dimension detection
 * and disk saves). Prevents OOM from giant data URLs — 20MB decoded ≈ ~26.7M
 * base64 characters. Images beyond this are treated conservatively (unknown
 * dimensions, skipped disk save).
 */
const MAX_FULL_DECODE_BYTES = 20 * 1024 * 1024; // 20MB decoded

/**
 * Pre-computed base64 character limit corresponding to `MAX_FULL_DECODE_BYTES`.
 * Each 4 base64 chars encode 3 bytes, so this is the max base64 string length
 * we'll fully decode.
 */
export const MAX_FULL_DECODE_BASE64_CHARS = Math.ceil(MAX_FULL_DECODE_BYTES / 3) * 4;

/** Parsed components of a base64 data URL. */
interface DataUrlParts {
  mimeType: string;
  data: string;
}

/** Image dimensions in pixels. */
export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * Parse a data URL into its MIME type and raw base64 data.
 *
 * Expects format: `data:<mimeType>;base64,<data>`
 *
 * @returns Parsed parts, or `null` if the URL is not a valid base64 data URL.
 */
export function extractBase64FromDataUrl(dataUrl: string): DataUrlParts | null {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex === -1) return null;

  const prefix = dataUrl.slice(0, commaIndex);
  const data = dataUrl.slice(commaIndex + 1);

  // Expect: data:<type>/<subtype>;base64
  const match = /^data:([a-zA-Z]+\/[a-zA-Z0-9.+_-]+);base64$/.exec(prefix);
  if (!match) return null;

  const mimeType = match[1];
  if (!mimeType) return null;

  return { mimeType, data };
}

/**
 * Convert a base64 string to a Buffer.
 *
 * @param base64 - Raw base64-encoded string (no data URL prefix).
 * @param maxBytes - If provided, decode only enough base64 characters to produce
 *                   approximately this many bytes. Useful for header-only inspection.
 * @returns A Buffer containing the decoded bytes.
 */
export function base64ToBuffer(base64: string, maxBytes?: number): Buffer {
  if (maxBytes !== undefined) {
    // Each group of 4 base64 chars → 3 bytes.
    // Slice at the nearest 4-char boundary to produce at least maxBytes.
    const charsNeeded = Math.ceil(maxBytes / 3) * 4;
    const sliced = base64.slice(0, charsNeeded);
    return Buffer.from(sliced, "base64");
  }
  return Buffer.from(base64, "base64");
}

/**
 * Extract image dimensions from a base64 data URL.
 *
 * Decodes only the first ~6KB of image data (enough for format headers).
 * If header-only decode fails (e.g., JPEG with large EXIF), falls back to
 * decoding the full base64 string.
 *
 * @returns Dimensions, or `null` if extraction fails.
 */
export function getImageDimensions(dataUrl: string): ImageDimensions | null {
  const parts = extractBase64FromDataUrl(dataUrl);
  if (!parts) return null;

  // Attempt 1: header-only decode
  const headerBuffer = base64ToBuffer(parts.data, HEADER_DECODE_BYTES);
  const headerResult = tryImageSize(headerBuffer);
  if (headerResult) return headerResult;

  // Full decode fallback: only if the data is larger than what the header attempt
  // already decoded (otherwise retrying won't help) and within the OOM safety cap.
  if (parts.data.length > Math.ceil(HEADER_DECODE_BYTES / 3) * 4 && parts.data.length <= MAX_FULL_DECODE_BASE64_CHARS) {
    const fullBuffer = base64ToBuffer(parts.data);
    const fullResult = tryImageSize(fullBuffer);
    if (fullResult) return fullResult;
  }

  // Both attempts failed or data too large — return null (caller treats conservatively)
  return null;
}

/**
 * Check whether image dimensions exceed a maximum pixel limit on either axis.
 */
export function isOversized(
  dimensions: ImageDimensions,
  maxDimension: number,
): boolean {
  return dimensions.width > maxDimension || dimensions.height > maxDimension;
}

/**
 * Attempt to extract dimensions using image-size.
 * Returns null on any error — never throws.
 */
function tryImageSize(buffer: Uint8Array): ImageDimensions | null {
  try {
    const result = imageSize(buffer);
    if (
      typeof result.width === "number" &&
      typeof result.height === "number" &&
      result.width > 0 &&
      result.height > 0
    ) {
      return { width: result.width, height: result.height };
    }
    return null;
  } catch {
    return null;
  }
}
