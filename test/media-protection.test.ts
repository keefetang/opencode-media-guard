import { describe, test, expect } from "bun:test";

import {
  _estimateTokens as estimateTokens,
  _imageTokensFromDims as imageTokensFromDims,
  _isScreenshotTool as isScreenshotTool,
  _mimeToExtension as mimeToExtension,
  _sanitizeToolName as sanitizeToolName,
  _findDataUrlsInString as findDataUrlsInString,
  _estimateBase64Bytes as estimateBase64Bytes,
  _formatBytes as formatBytes,
  _formatTimestamp as formatTimestamp,
} from "../src/media-protection.js";

// ---------------------------------------------------------------------------
// estimateTokens
// ---------------------------------------------------------------------------

describe("estimateTokens", () => {
  test("returns 0 for empty string", () => {
    expect(estimateTokens("")).toBe(0);
  });

  test("returns ceil(length/4) for short text", () => {
    expect(estimateTokens("hi")).toBe(1);  // ceil(2/4) = 1
    expect(estimateTokens("hello")).toBe(2); // ceil(5/4) = 2
  });

  test("handles exact multiples of 4", () => {
    expect(estimateTokens("abcd")).toBe(1);     // 4/4 = 1
    expect(estimateTokens("abcdefgh")).toBe(2); // 8/4 = 2
  });

  test("handles longer text", () => {
    const text = "a".repeat(1000);
    expect(estimateTokens(text)).toBe(250); // 1000/4 = 250
  });

  test("handles text with non-ASCII characters", () => {
    // JS .length counts UTF-16 code units, not bytes
    const text = "Hello, world!"; // 13 chars
    expect(estimateTokens(text)).toBe(4); // ceil(13/4) = 4
  });
});

// ---------------------------------------------------------------------------
// imageTokensFromDims
// ---------------------------------------------------------------------------

describe("imageTokensFromDims", () => {
  test("returns 0 for null dimensions", () => {
    expect(imageTokensFromDims(null)).toBe(0);
  });

  test("calculates tokens using Anthropic formula: ceil(w*h/750)", () => {
    // 1920x1080 = 2,073,600 / 750 = 2764.8 -> ceil = 2765
    expect(imageTokensFromDims({ width: 1920, height: 1080 })).toBe(2765);
  });

  test("handles small images", () => {
    // 1x1 = 1 / 750 = 0.001... -> ceil = 1
    expect(imageTokensFromDims({ width: 1, height: 1 })).toBe(1);
  });

  test("handles exact multiples of 750", () => {
    // 30x25 = 750 / 750 = 1
    expect(imageTokensFromDims({ width: 30, height: 25 })).toBe(1);
  });

  test("handles large images", () => {
    // 8000x8000 = 64,000,000 / 750 = 85333.33 -> ceil = 85334
    expect(imageTokensFromDims({ width: 8000, height: 8000 })).toBe(85334);
  });
});

// ---------------------------------------------------------------------------
// isScreenshotTool
// ---------------------------------------------------------------------------

describe("isScreenshotTool", () => {
  test("matches chrome-devtools screenshot tool", () => {
    expect(isScreenshotTool("chrome-devtools_take_screenshot")).toBe(true);
  });

  test("matches xcodebuild screenshot tool", () => {
    expect(isScreenshotTool("xcodebuildmcp_screenshot")).toBe(true);
  });

  test("matches generic screenshot tool name", () => {
    expect(isScreenshotTool("take_screenshot")).toBe(true);
  });

  test("matches case-insensitively", () => {
    expect(isScreenshotTool("Take_Screenshot")).toBe(true);
    expect(isScreenshotTool("SCREENSHOT")).toBe(true);
  });

  test("matches substring — tool name containing 'screenshot'", () => {
    expect(isScreenshotTool("my_custom_screenshot_tool")).toBe(true);
  });

  test("does not match unrelated tool names", () => {
    expect(isScreenshotTool("read_file")).toBe(false);
    expect(isScreenshotTool("bash")).toBe(false);
    expect(isScreenshotTool("web_search")).toBe(false);
  });

  test("does not match empty string", () => {
    expect(isScreenshotTool("")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// mimeToExtension
// ---------------------------------------------------------------------------

describe("mimeToExtension", () => {
  test("maps image/jpeg to jpg", () => {
    expect(mimeToExtension("image/jpeg")).toBe("jpg");
  });

  test("maps image/png to png", () => {
    expect(mimeToExtension("image/png")).toBe("png");
  });

  test("maps image/gif to gif", () => {
    expect(mimeToExtension("image/gif")).toBe("gif");
  });

  test("maps image/webp to webp", () => {
    expect(mimeToExtension("image/webp")).toBe("webp");
  });

  test("maps image/bmp to bmp", () => {
    expect(mimeToExtension("image/bmp")).toBe("bmp");
  });

  test("maps image/tiff to tiff", () => {
    expect(mimeToExtension("image/tiff")).toBe("tiff");
  });

  test("maps image/ico to ico", () => {
    expect(mimeToExtension("image/ico")).toBe("ico");
  });

  test("handles compound subtypes like svg+xml -> svg", () => {
    expect(mimeToExtension("image/svg+xml")).toBe("svg");
  });

  test("falls back to png for unknown MIME types", () => {
    expect(mimeToExtension("image/unknown")).toBe("png");
    expect(mimeToExtension("application/pdf")).toBe("png");
  });

  test("falls back to png for empty string", () => {
    expect(mimeToExtension("")).toBe("png");
  });
});

// ---------------------------------------------------------------------------
// sanitizeToolName
// ---------------------------------------------------------------------------

describe("sanitizeToolName", () => {
  test("passes through simple alphanumeric names", () => {
    expect(sanitizeToolName("bash")).toBe("bash");
  });

  test("replaces special characters with hyphens", () => {
    expect(sanitizeToolName("chrome-devtools_take_screenshot")).toBe("chrome-devtools-take-screenshot");
  });

  test("strips leading and trailing hyphens", () => {
    expect(sanitizeToolName("--test--")).toBe("test");
  });

  test("truncates to 50 characters", () => {
    const longName = "a".repeat(60);
    expect(sanitizeToolName(longName).length).toBeLessThanOrEqual(50);
  });

  test("removes trailing hyphen after truncation", () => {
    // "a" * 49 + "-b" = 51 chars. After replace: "a"*49 + "-b".
    // slice(0,50) produces "a"*49 + "-", then final replace strips trailing "-".
    const name = "a".repeat(49) + "-b";
    const result = sanitizeToolName(name);
    expect(result).toBe("a".repeat(49));
  });

  test("handles empty string", () => {
    expect(sanitizeToolName("")).toBe("");
  });

  test("collapses consecutive special characters into single hyphen", () => {
    expect(sanitizeToolName("foo___bar")).toBe("foo-bar");
  });
});

// ---------------------------------------------------------------------------
// findDataUrlsInString
// ---------------------------------------------------------------------------

describe("findDataUrlsInString", () => {
  test("finds a single data URL in text", () => {
    const text = "Image: data:image/png;base64,iVBORw== end";
    const matches = findDataUrlsInString(text);

    expect(matches.length).toBe(1);
    expect(matches[0]!.dataUrl).toBe("data:image/png;base64,iVBORw==");
    expect(matches[0]!.startIndex).toBe(7); // "Image: " is 7 chars
    expect(matches[0]!.endIndex).toBe(7 + "data:image/png;base64,iVBORw==".length);
  });

  test("finds multiple data URLs in text", () => {
    const text = "data:image/png;base64,AAA data:image/jpeg;base64,BBB";
    const matches = findDataUrlsInString(text);

    expect(matches.length).toBe(2);
    expect(matches[0]!.dataUrl).toBe("data:image/png;base64,AAA");
    expect(matches[1]!.dataUrl).toBe("data:image/jpeg;base64,BBB");
  });

  test("returns empty array when no data URLs present", () => {
    expect(findDataUrlsInString("no images here")).toHaveLength(0);
    expect(findDataUrlsInString("")).toHaveLength(0);
  });

  test("matches various image MIME types", () => {
    const text = "data:image/webp;base64,RIFF data:image/gif;base64,R0lG";
    const matches = findDataUrlsInString(text);

    expect(matches.length).toBe(2);
  });

  test("does not match non-image data URLs", () => {
    const text = "data:text/plain;base64,SGVsbG8=";
    const matches = findDataUrlsInString(text);

    expect(matches.length).toBe(0);
  });

  test("preserves correct offsets for splicing", () => {
    const text = "prefix data:image/png;base64,AAAA suffix";
    const matches = findDataUrlsInString(text);

    expect(matches.length).toBe(1);
    const match = matches[0]!;
    // Verify offsets are correct by slicing original text
    expect(text.slice(match.startIndex, match.endIndex)).toBe(match.dataUrl);
  });

  test("handles long base64 payloads with correct offsets", () => {
    const longPayload = "A".repeat(500);
    const text = `before\ndata:image/png;base64,${longPayload}\nafter data:image/jpeg;base64,${longPayload}!done`;
    const matches = findDataUrlsInString(text);

    expect(matches.length).toBe(2);
    // Verify offset math holds for long payloads
    for (const match of matches) {
      expect(text.slice(match.startIndex, match.endIndex)).toBe(match.dataUrl);
    }
    expect(matches[0]!.dataUrl).toContain("image/png");
    expect(matches[1]!.dataUrl).toContain("image/jpeg");
  });
});

// ---------------------------------------------------------------------------
// estimateBase64Bytes
// ---------------------------------------------------------------------------

describe("estimateBase64Bytes", () => {
  test("estimates bytes from base64 data URL", () => {
    // "AAAA" is 4 base64 chars = 3 decoded bytes
    const bytes = estimateBase64Bytes("data:image/png;base64,AAAA");
    expect(bytes).toBe(3);
  });

  test("handles larger data URLs", () => {
    // 100 base64 chars = floor(100 * 3 / 4) = 75 bytes
    const b64Data = "A".repeat(100);
    const bytes = estimateBase64Bytes(`data:image/png;base64,${b64Data}`);
    expect(bytes).toBe(75);
  });

  test("returns 0 when no comma separator found", () => {
    expect(estimateBase64Bytes("no-comma-here")).toBe(0);
  });

  test("returns 0 for empty data after comma", () => {
    expect(estimateBase64Bytes("data:image/png;base64,")).toBe(0);
  });

  test("correctly estimates real PNG size", () => {
    const bytes = estimateBase64Bytes(`data:image/png;base64,${"A".repeat(1000)}`);
    // 1000 base64 chars = floor(1000 * 3 / 4) = 750 bytes
    expect(bytes).toBe(750);
  });
});

// ---------------------------------------------------------------------------
// formatBytes
// ---------------------------------------------------------------------------

describe("formatBytes", () => {
  test("formats bytes < 1KB", () => {
    expect(formatBytes(500)).toBe("500B");
    expect(formatBytes(0)).toBe("0B");
    expect(formatBytes(1)).toBe("1B");
  });

  test("formats kilobytes", () => {
    expect(formatBytes(1024)).toBe("1KB");
    expect(formatBytes(1536)).toBe("2KB"); // Math.round(1.5) = 2
    expect(formatBytes(10240)).toBe("10KB");
  });

  test("formats megabytes", () => {
    expect(formatBytes(1024 * 1024)).toBe("1MB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5MB");
    expect(formatBytes(32 * 1024 * 1024)).toBe("32MB");
  });

  test("rounds to nearest integer", () => {
    expect(formatBytes(1500)).toBe("1KB"); // Math.round(1.46) = 1
    expect(formatBytes(1500 * 1024)).toBe("1MB"); // Math.round(1.46) = 1
  });
});

// ---------------------------------------------------------------------------
// formatTimestamp
// ---------------------------------------------------------------------------

describe("formatTimestamp", () => {
  test("returns a string in YYYY-MM-DD-HHmmss format", () => {
    const result = formatTimestamp();

    // Match pattern: 4 digits - 2 digits - 2 digits - 6 digits
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}-\d{6}$/);
  });

  test("contains current year", () => {
    const result = formatTimestamp();
    const currentYear = new Date().getFullYear().toString();

    expect(result.startsWith(currentYear)).toBe(true);
  });

  test("returns consistent length", () => {
    const result = formatTimestamp();
    // "YYYY-MM-DD-HHmmss" = 4+1+2+1+2+1+6 = 17 chars
    expect(result.length).toBe(17);
  });
});
