import { describe, test, expect } from "bun:test";

import {
  extractBase64FromDataUrl,
  base64ToBuffer,
  getImageDimensions,
  isOversized,
  MAX_FULL_DECODE_BASE64_CHARS,
  type ImageDimensions,
} from "../src/image-utils.js";

// ---------------------------------------------------------------------------
// Minimal test images as base64 constants
// ---------------------------------------------------------------------------

/**
 * 1x1 white PNG — smallest valid PNG.
 * Created via: Buffer.from(new Uint8Array(minimal_png)).toString("base64")
 */
const PNG_1X1_BASE64 = (() => {
  // Minimal 1x1 white PNG (67 bytes)
  const bytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR chunk
    0x00, 0x00, 0x00, 0x01, // width: 1
    0x00, 0x00, 0x00, 0x01, // height: 1
    0x08, 0x02,             // bit depth: 8, color type: 2 (RGB)
    0x00, 0x00, 0x00,       // compression, filter, interlace
    0x90, 0x77, 0x53, 0xde, // CRC
    0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, // IDAT chunk
    0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, // compressed data
    0x00, 0x02, 0x00, 0x01, // data + checksum
    0xe2, 0x21, 0xbc, 0x33, // CRC
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, // IEND chunk
    0xae, 0x42, 0x60, 0x82, // CRC
  ]);
  return Buffer.from(bytes).toString("base64");
})();

const PNG_1X1_DATA_URL = `data:image/png;base64,${PNG_1X1_BASE64}`;

/**
 * 2x3 RGB PNG — verifies non-square dimension extraction.
 * Created by manually constructing valid PNG chunks.
 */
const PNG_2X3_BASE64 = (() => {
  // For a 2x3 RGB PNG, we need:
  // - IHDR: width=2, height=3, bit_depth=8, color_type=2 (RGB)
  // - IDAT: zlib-compressed filtered scanlines
  // - IEND
  //
  // Each scanline: 1 filter byte + 2 pixels * 3 bytes = 7 bytes
  // 3 scanlines = 21 bytes of raw data
  // We'll use filter byte 0 (none) for simplicity and white pixels (0xFF)
  const { deflateSync } = require("node:zlib") as typeof import("node:zlib");

  function crc32(data: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function makeChunk(type: string, data: Uint8Array): Uint8Array {
    const typeBytes = new TextEncoder().encode(type);
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, data.length);

    const crcInput = new Uint8Array(typeBytes.length + data.length);
    crcInput.set(typeBytes, 0);
    crcInput.set(data, typeBytes.length);
    const crcVal = crc32(crcInput);
    const crcBytes = new Uint8Array(4);
    new DataView(crcBytes.buffer).setUint32(0, crcVal);

    const chunk = new Uint8Array(4 + 4 + data.length + 4);
    chunk.set(length, 0);
    chunk.set(typeBytes, 4);
    chunk.set(data, 8);
    chunk.set(crcBytes, 8 + data.length);
    return chunk;
  }

  // IHDR data: width(4) + height(4) + depth(1) + color(1) + comp(1) + filter(1) + interlace(1)
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, 2);  // width
  ihdrView.setUint32(4, 3);  // height
  ihdrData[8] = 8;           // bit depth
  ihdrData[9] = 2;           // color type (RGB)

  // Raw scanlines: 3 rows, each: filter_byte(0) + 2 pixels * 3 channels
  const rawData = new Uint8Array(3 * 7); // all zeros = black pixels with no filter
  const compressed = deflateSync(Buffer.from(rawData));

  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = makeChunk("IHDR", ihdrData);
  const idat = makeChunk("IDAT", new Uint8Array(compressed));
  const iend = makeChunk("IEND", new Uint8Array(0));

  const png = new Uint8Array(signature.length + ihdr.length + idat.length + iend.length);
  let offset = 0;
  png.set(signature, offset); offset += signature.length;
  png.set(ihdr, offset); offset += ihdr.length;
  png.set(idat, offset); offset += idat.length;
  png.set(iend, offset);

  return Buffer.from(png).toString("base64");
})();

const PNG_2X3_DATA_URL = `data:image/png;base64,${PNG_2X3_BASE64}`;

/**
 * Minimal valid JPEG — 1x1 pixel.
 * Smallest valid JFIF with SOF0 marker declaring 1x1 dimensions.
 */
const JPEG_1X1_BASE64 = (() => {
  // Minimal 1x1 JPEG. We use a known-good minimal JPEG byte sequence.
  // SOI + APP0 (JFIF) + DQT + SOF0 (1x1) + DHT + SOS + scan data + EOI
  const hex =
    "ffd8ffe000104a46494600010100000100010000" + // SOI + APP0 JFIF
    "ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432" + // DQT
    "ffc0000b080001000101011100" + // SOF0: 1x1, 1 component
    "ffc4001f0000010501010101010100000000000000000102030405060708090a0b" + // DHT
    "ffda00080101000003f400" + // SOS
    "7b40" + // Minimal scan data
    "ffd9"; // EOI
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return Buffer.from(bytes).toString("base64");
})();

const JPEG_1X1_DATA_URL = `data:image/jpeg;base64,${JPEG_1X1_BASE64}`;

// ---------------------------------------------------------------------------
// extractBase64FromDataUrl
// ---------------------------------------------------------------------------

describe("extractBase64FromDataUrl", () => {
  test("parses valid PNG data URL", () => {
    const result = extractBase64FromDataUrl("data:image/png;base64,iVBORw==");

    expect(result).not.toBeNull();
    expect(result!.mimeType).toBe("image/png");
    expect(result!.data).toBe("iVBORw==");
  });

  test("parses valid JPEG data URL", () => {
    const result = extractBase64FromDataUrl("data:image/jpeg;base64,/9j/4AAQ");

    expect(result).not.toBeNull();
    expect(result!.mimeType).toBe("image/jpeg");
    expect(result!.data).toBe("/9j/4AAQ");
  });

  test("parses compound MIME subtypes like svg+xml", () => {
    const result = extractBase64FromDataUrl("data:image/svg+xml;base64,PHN2Zw==");

    expect(result).not.toBeNull();
    expect(result!.mimeType).toBe("image/svg+xml");
    expect(result!.data).toBe("PHN2Zw==");
  });

  test("parses webp data URL", () => {
    const result = extractBase64FromDataUrl("data:image/webp;base64,UklGRg==");

    expect(result).not.toBeNull();
    expect(result!.mimeType).toBe("image/webp");
  });

  test("returns null for missing comma separator", () => {
    expect(extractBase64FromDataUrl("data:image/png;base64")).toBeNull();
  });

  test("returns null for missing base64 marker", () => {
    expect(extractBase64FromDataUrl("data:image/png,iVBORw==")).toBeNull();
  });

  test("returns null for non-data URL", () => {
    expect(extractBase64FromDataUrl("https://example.com/image.png")).toBeNull();
  });

  test("returns null for empty string", () => {
    expect(extractBase64FromDataUrl("")).toBeNull();
  });

  test("parses non-image MIME types — filtering is caller's responsibility", () => {
    // extractBase64FromDataUrl accepts any type/subtype format;
    // callers (findDataUrlsInString) are responsible for image-only filtering
    const result = extractBase64FromDataUrl("data:text/plain;base64,SGVsbG8=");
    expect(result).not.toBeNull();
    expect(result!.mimeType).toBe("text/plain");
  });
});

// ---------------------------------------------------------------------------
// base64ToBuffer
// ---------------------------------------------------------------------------

describe("base64ToBuffer", () => {
  test("decodes full base64 string", () => {
    const original = "Hello, World!";
    const b64 = Buffer.from(original).toString("base64");
    const buf = base64ToBuffer(b64);

    expect(buf.toString("utf-8")).toBe(original);
  });

  test("decodes with maxBytes truncation", () => {
    // Create a buffer larger than our maxBytes
    const original = Buffer.alloc(1000, 0x42); // 1000 bytes of 'B'
    const b64 = original.toString("base64");
    const buf = base64ToBuffer(b64, 100);

    // Should produce approximately 100 bytes (rounded up to 4-char boundary)
    expect(buf.length).toBeLessThanOrEqual(102); // ceil(100/3)*4 = 136 chars -> 102 bytes
    expect(buf.length).toBeGreaterThanOrEqual(99);
  });

  test("returns full buffer when maxBytes exceeds data length", () => {
    const original = "short";
    const b64 = Buffer.from(original).toString("base64");
    const buf = base64ToBuffer(b64, 10000);

    expect(buf.toString("utf-8")).toBe(original);
  });

  test("handles empty string", () => {
    const buf = base64ToBuffer("");
    expect(buf.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// getImageDimensions
// ---------------------------------------------------------------------------

describe("getImageDimensions", () => {
  test("extracts dimensions from 1x1 PNG", () => {
    const dims = getImageDimensions(PNG_1X1_DATA_URL);

    expect(dims).not.toBeNull();
    expect(dims!.width).toBe(1);
    expect(dims!.height).toBe(1);
  });

  test("extracts dimensions from 2x3 PNG", () => {
    const dims = getImageDimensions(PNG_2X3_DATA_URL);

    expect(dims).not.toBeNull();
    expect(dims!.width).toBe(2);
    expect(dims!.height).toBe(3);
  });

  test("extracts dimensions from JPEG", () => {
    const dims = getImageDimensions(JPEG_1X1_DATA_URL);

    expect(dims).not.toBeNull();
    expect(dims!.width).toBe(1);
    expect(dims!.height).toBe(1);
  });

  test("returns null for invalid base64 data", () => {
    const dims = getImageDimensions("data:image/png;base64,notvalidbase64!!!");

    expect(dims).toBeNull();
  });

  test("returns null for truncated PNG header", () => {
    // Only the PNG signature, no IHDR
    const truncated = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const dims = getImageDimensions(`data:image/png;base64,${truncated}`);

    expect(dims).toBeNull();
  });

  test("returns null for non-image base64 data", () => {
    const textAsBase64 = Buffer.from("This is plain text, not an image").toString("base64");
    const dims = getImageDimensions(`data:image/png;base64,${textAsBase64}`);

    expect(dims).toBeNull();
  });

  test("returns null for invalid data URL format", () => {
    expect(getImageDimensions("not-a-data-url")).toBeNull();
  });

  test("returns null for empty base64 data", () => {
    expect(getImageDimensions("data:image/png;base64,")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// isOversized
// ---------------------------------------------------------------------------

describe("isOversized", () => {
  test("returns false when both dimensions are within limit", () => {
    expect(isOversized({ width: 1920, height: 1080 }, 8000)).toBe(false);
  });

  test("returns false when dimensions exactly equal the limit", () => {
    expect(isOversized({ width: 8000, height: 8000 }, 8000)).toBe(false);
  });

  test("returns true when width exceeds limit", () => {
    expect(isOversized({ width: 8001, height: 1080 }, 8000)).toBe(true);
  });

  test("returns true when height exceeds limit", () => {
    expect(isOversized({ width: 1920, height: 8001 }, 8000)).toBe(true);
  });

  test("returns true when both dimensions exceed limit", () => {
    expect(isOversized({ width: 9000, height: 9000 }, 8000)).toBe(true);
  });

  test("works with the multi-image 2000px limit", () => {
    // Normal viewport screenshot at 2x DPR: 2560x1600
    expect(isOversized({ width: 2560, height: 1600 }, 2000)).toBe(true);
    // Within the multi-image limit
    expect(isOversized({ width: 1920, height: 1080 }, 2000)).toBe(false);
  });

  test("handles 1x1 image", () => {
    expect(isOversized({ width: 1, height: 1 }, 8000)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// MAX_FULL_DECODE_BASE64_CHARS
// ---------------------------------------------------------------------------

describe("MAX_FULL_DECODE_BASE64_CHARS", () => {
  test("is computed from 20MB decoded limit", () => {
    // 20MB = 20 * 1024 * 1024 = 20971520 bytes
    // ceil(20971520 / 3) * 4 = 6990508 * 4 = 27962032
    const expected = Math.ceil((20 * 1024 * 1024) / 3) * 4;
    expect(MAX_FULL_DECODE_BASE64_CHARS).toBe(expected);
  });

  test("is a positive number", () => {
    expect(MAX_FULL_DECODE_BASE64_CHARS).toBeGreaterThan(0);
  });
});
