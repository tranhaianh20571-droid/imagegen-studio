// Byte-level integrity tests for src/validator.mjs.
//
// Every fixture is generated in memory: no network, no external files, no
// third-party image libraries. The tests pin the contract that store.mjs and
// the MCP resource reader rely on:
//   validateAsset(buf) -> { format, mimeType, width, height, bytes, frameCount }
// and that truncated/corrupt/injected payloads raise ImageIntegrityError.

import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { randomBytes } from "node:crypto";

import {
  EXTENSIONS,
  ImageIntegrityError,
  MIME_TYPES,
  detectFormat,
  parseDimensions,
  sniffExtension,
  validateAsset,
  validateImages,
} from "../src/validator.mjs";

/* -------------------------------------------------------------------------- */
/* Fixture builders                                                           */
/* -------------------------------------------------------------------------- */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function pngChunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function makePng({
  width = 16,
  height = 12,
  colorType = 6,
  bitDepth = 8,
  seed = 7,
  noise = false,
} = {}) {
  const channels = PNG_CHANNELS[colorType];
  assert.ok(channels, `test fixture does not support PNG color type ${colorType}`);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filtering
  ihdr[12] = 0; // interlace
  const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
  const stride = rowBytes + 1;
  const raw = Buffer.alloc(stride * height);
  const noiseBytes = noise ? randomBytes(rowBytes * height) : null;
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter type "None"
    for (let x = 0; x < rowBytes; x += 1) {
      raw[y * stride + 1 + x] = noise
        ? noiseBytes[y * rowBytes + x]
        : (x * 31 + y * 17 + seed) & 0xff;
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeJpeg({ width = 64, height = 48 } = {}) {
  const jfif = Buffer.concat([
    Buffer.from("JFIF\0", "latin1"),
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  ]); // 14-byte APP0 payload
  const app0Header = Buffer.from([0xff, 0xe0, 0x00, 0x10]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3; // component count
  // Three components, 3 bytes each (id, sampling, quant table).
  Buffer.from([1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]).copy(sof, 10);
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x0c,
    0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00,
  ]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app0Header,
    jfif,
    sof,
    sos,
    Buffer.from([0x12, 0x34, 0x56, 0x78]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeWebp({ width = 40, height = 30 } = {}) {
  const vp8l = Buffer.alloc(5);
  vp8l[0] = 0x2f; // VP8L signature
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  vp8l.writeUInt32LE(bits >>> 0, 1);
  const chunk = Buffer.alloc(8 + 5 + 1); // odd payload gets one padding byte
  chunk.write("VP8L", 0, "latin1");
  chunk.writeUInt32LE(5, 4);
  vp8l.copy(chunk, 8);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "latin1");
  riff.writeUInt32LE(12 + chunk.length - 8, 4);
  riff.write("WEBP", 8, "latin1");
  return Buffer.concat([riff, chunk]);
}

/**
 * GIF89a with a 2-entry global color table. Each frame is a Graphic Control
 * Extension + Image Descriptor + one LZW sub-block, which is exactly what the
 * validator counts to derive frameCount.
 */
function makeGif({ width = 32, height = 24, frames = 5, withTrailer = true } = {}) {
  const parts = [Buffer.from("GIF89a", "latin1")];
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0x80; // global color table flag, 2 entries
  lsd[5] = 0; // background color index
  lsd[6] = 0; // aspect ratio
  parts.push(lsd);
  parts.push(Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff, 0xff])); // global color table
  for (let index = 0; index < frames; index += 1) {
    // Graphic Control Extension: 21 F9 04 <packed> <delay lo> <delay hi> 00 00
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]));
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor.writeUInt16LE(0, 1); // left
    descriptor.writeUInt16LE(0, 3); // top
    descriptor.writeUInt16LE(width, 5);
    descriptor.writeUInt16LE(height, 7);
    descriptor[9] = 0; // no local color table
    parts.push(descriptor);
    // LZW minimum code size 2, one 2-byte sub-block, block terminator.
    parts.push(Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]));
  }
  if (withTrailer) parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

const VALID_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200">',
  '<rect width="320" height="200" fill="#123456"/>',
  '<circle cx="160" cy="100" r="40" fill="#fedcba"/>',
  "</svg>",
].join("");

/* -------------------------------------------------------------------------- */
/* Assertion helper                                                           */
/* -------------------------------------------------------------------------- */

function throwsIntegrity(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ImageIntegrityError, `expected ImageIntegrityError, got ${error && error.name}`);
    assert.equal(error.code, "IMAGE_INTEGRITY");
    assert.match(error.message, pattern);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* Lookup tables                                                              */
/* -------------------------------------------------------------------------- */

test("MIME_TYPES / EXTENSIONS cover every supported format", () => {
  assert.deepEqual(MIME_TYPES, {
    png: "image/png",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    svg: "image/svg+xml",
  });
  assert.deepEqual(EXTENSIONS, {
    png: "png",
    jpeg: "jpg",
    webp: "webp",
    gif: "gif",
    svg: "svg",
  });
  assert.ok(Object.isFrozen(MIME_TYPES));
  assert.ok(Object.isFrozen(EXTENSIONS));
});

/* -------------------------------------------------------------------------- */
/* PNG                                                                        */
/* -------------------------------------------------------------------------- */

test("PNG: valid RGBA file returns normalized metadata", () => {
  const png = makePng({ width: 31, height: 17 });
  const meta = validateAsset(png);
  assert.deepEqual(meta, {
    format: "png",
    mimeType: "image/png",
    width: 31,
    height: 17,
    bytes: png.length,
    frameCount: 1,
  });
  assert.equal(detectFormat(png), "png");
  assert.equal(sniffExtension(png), "png");
  assert.deepEqual(parseDimensions(png), { width: 31, height: 17 });
});

test("PNG: grayscale and RGB color types are accepted", () => {
  const gray = validateAsset(makePng({ width: 9, height: 4, colorType: 0 }));
  assert.equal(gray.width, 9);
  assert.equal(gray.height, 4);
  const rgb = validateAsset(makePng({ width: 12, height: 7, colorType: 2 }));
  assert.equal(rgb.width, 12);
  assert.equal(rgb.height, 7);
});

test("PNG: truncated inside IDAT is rejected", () => {
  const png = makePng();
  const idatStart = png.indexOf(Buffer.from("IDAT", "latin1"));
  assert.ok(idatStart > 0);
  const truncated = png.subarray(0, idatStart + 4 + 6);
  throwsIntegrity(() => validateAsset(truncated), /truncated inside IDAT/);
});

test("PNG: missing IEND chunk is rejected", () => {
  const png = makePng();
  const withoutIend = png.subarray(0, png.length - 12);
  throwsIntegrity(() => validateAsset(withoutIend), /IEND/);
});

test("PNG: CRC corruption is rejected", () => {
  const png = makePng();
  const idatStart = png.indexOf(Buffer.from("IDAT", "latin1"));
  const corrupted = Buffer.from(png);
  corrupted[idatStart + 4 + 2] ^= 0xff; // flip one compressed byte
  throwsIntegrity(() => validateAsset(corrupted), /CRC mismatch in IDAT/);

  const badIhdr = Buffer.from(png);
  badIhdr[20] ^= 0xff; // IHDR payload, CRC now stale
  throwsIntegrity(() => validateAsset(badIhdr), /CRC mismatch in IHDR/);
});

test("PNG: corrupt IDAT stream is rejected", () => {
  const png = makePng({ width: 8, height: 8 });
  const idatStart = png.indexOf(Buffer.from("IDAT", "latin1"));
  const length = png.readUInt32BE(idatStart - 4);
  const dataStart = idatStart + 4;
  const dataEnd = dataStart + length;
  // Rewrite the IDAT payload with bytes that are not a zlib stream but recompute
  // the CRC so only the inflate step can catch it.
  const bogus = Buffer.alloc(length, 0x00);
  bogus[0] = 0x78; // looks like zlib
  bogus[1] = 0x9c;
  const typeAndData = Buffer.concat([Buffer.from("IDAT", "latin1"), bogus]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  const rebuilt = Buffer.concat([png.subarray(0, dataStart), bogus, crc, png.subarray(dataEnd + 4)]);
  throwsIntegrity(() => validateAsset(rebuilt), /IDAT stream is corrupt/);
});

/* -------------------------------------------------------------------------- */
/* JPEG                                                                       */
/* -------------------------------------------------------------------------- */

test("JPEG: valid file returns dimensions from the SOF marker", () => {
  const jpeg = makeJpeg({ width: 640, height: 480 });
  const meta = validateAsset(jpeg);
  assert.deepEqual(meta, {
    format: "jpeg",
    mimeType: "image/jpeg",
    width: 640,
    height: 480,
    bytes: jpeg.length,
    frameCount: 1,
  });
  assert.equal(detectFormat(jpeg), "jpeg");
  assert.equal(sniffExtension(jpeg), "jpg");
  assert.deepEqual(parseDimensions(jpeg), { width: 640, height: 480 });
});

test("JPEG: missing EOI marker is rejected", () => {
  const jpeg = makeJpeg();
  const truncated = jpeg.subarray(0, jpeg.length - 2);
  throwsIntegrity(() => validateAsset(truncated), /missing EOI/);
});

test("JPEG: missing SOF frame header is rejected", () => {
  const jpeg = makeJpeg();
  const sofStart = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(sofStart > 0);
  const withoutSof = Buffer.concat([jpeg.subarray(0, sofStart), jpeg.subarray(jpeg.indexOf(Buffer.from([0xff, 0xda])))]);
  throwsIntegrity(() => validateAsset(withoutSof), /no frame header \(SOF\)/);
});

/* -------------------------------------------------------------------------- */
/* WebP                                                                       */
/* -------------------------------------------------------------------------- */

test("WebP: valid VP8L file returns dimensions", () => {
  const webp = makeWebp({ width: 300, height: 200 });
  const meta = validateAsset(webp);
  assert.deepEqual(meta, {
    format: "webp",
    mimeType: "image/webp",
    width: 300,
    height: 200,
    bytes: webp.length,
    frameCount: 1,
  });
  assert.equal(detectFormat(webp), "webp");
  assert.equal(sniffExtension(webp), "webp");
  assert.deepEqual(parseDimensions(webp), { width: 300, height: 200 });
});

test("WebP: declared RIFF length mismatch is rejected", () => {
  const webp = Buffer.from(makeWebp());
  webp.writeUInt32LE(webp.readUInt32LE(4) + 4, 4);
  throwsIntegrity(() => validateAsset(webp), /length mismatch/);
});

test("WebP: VP8L chunk truncation is rejected", () => {
  const webp = makeWebp({ width: 30, height: 20 });
  const truncated = webp.subarray(0, webp.length - 4);
  throwsIntegrity(() => validateAsset(truncated), /WebP length mismatch|chunk is truncated/);
});

/* -------------------------------------------------------------------------- */
/* GIF                                                                        */
/* -------------------------------------------------------------------------- */

test("GIF: multi-frame animation reports the real frame count", () => {
  const gif = makeGif({ width: 48, height: 32, frames: 7 });
  const meta = validateAsset(gif);
  assert.deepEqual(meta, {
    format: "gif",
    mimeType: "image/gif",
    width: 48,
    height: 32,
    bytes: gif.length,
    frameCount: 7,
  });
  assert.equal(detectFormat(gif), "gif");
  assert.equal(sniffExtension(gif), "gif");
  assert.deepEqual(parseDimensions(gif), { width: 48, height: 32 });
});

test("GIF: single-frame image reports frameCount 1", () => {
  const meta = validateAsset(makeGif({ frames: 1 }));
  assert.equal(meta.frameCount, 1);
});

test("GIF: missing 0x3B trailer is rejected", () => {
  const gif = makeGif({ frames: 4, withTrailer: false });
  throwsIntegrity(() => validateAsset(gif), /missing 0x3B trailer/);
});

test("GIF: truncated frame data is rejected", () => {
  const gif = makeGif({ frames: 3 });
  const truncated = gif.subarray(0, gif.length - 8);
  throwsIntegrity(() => validateAsset(truncated), /truncated/);
});

test("GIF: non-padding bytes after the trailer are rejected", () => {
  const gif = Buffer.concat([makeGif({ frames: 2 }), Buffer.from([0x3b, 0xff])]);
  throwsIntegrity(() => validateAsset(gif), /non-padding data after the 0x3B trailer/);
});

/* -------------------------------------------------------------------------- */
/* SVG                                                                        */
/* -------------------------------------------------------------------------- */

test("SVG: valid vector returns width/height and null frameCount", () => {
  const svg = Buffer.from(VALID_SVG, "utf8");
  const meta = validateAsset(svg);
  assert.deepEqual(meta, {
    format: "svg",
    mimeType: "image/svg+xml",
    width: 320,
    height: 200,
    bytes: svg.length,
    frameCount: null,
  });
  assert.equal(detectFormat(svg), "svg");
  assert.equal(sniffExtension(svg), "svg");
  assert.deepEqual(parseDimensions(svg), { width: 320, height: 200 });
});

test("SVG: dimensions fall back to the viewBox", () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><path d="M0 0h1v1z"/></svg>');
  const meta = validateAsset(svg);
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 360);
});

test("SVG: a <script> element is rejected", () => {
  const injected = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert("pwned")</script></svg>',
  );
  throwsIntegrity(() => validateAsset(injected), /<script>/);
});

test("SVG: mixed-case or spaced < script> is still rejected", () => {
  throwsIntegrity(
    () => validateAsset(Buffer.from('<svg width="1" height="1">< ScRiPt >alert(1)</sCrIpT></svg>')),
    /script/,
  );
});

test("SVG: javascript: URIs and missing closing tags are rejected", () => {
  throwsIntegrity(
    () => validateAsset(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><a href="javascript:alert(1)"><text>x</text></a></svg>')),
    /javascript:/,
  );
  throwsIntegrity(
    () => validateAsset(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect/></svgx>')),
    /missing the closing <\/svg>/,
  );
});

test("SVG: UTF-8 BOM and leading XML declaration are accepted", () => {
  const withBom = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('<?xml version="1.0"?>' + VALID_SVG, "utf8"),
  ]);
  const meta = validateAsset(withBom);
  assert.equal(meta.format, "svg");
  assert.equal(meta.width, 320);
});

/* -------------------------------------------------------------------------- */
/* Generic / batch behaviour                                                  */
/* -------------------------------------------------------------------------- */

test("detectFormat returns null for unrecognized bytes", () => {
  assert.equal(detectFormat(Buffer.from("plain text that is not an image")), null);
  assert.equal(detectFormat(Buffer.alloc(0)), null);
  assert.equal(sniffExtension(Buffer.from([1, 2, 3, 4, 5])), null);
  throwsIntegrity(() => validateAsset(Buffer.from("nope")), /Unrecognized image format/);
});

test("validateAsset accepts Uint8Array input", () => {
  const png = makePng({ width: 6, height: 5 });
  const meta = validateAsset(new Uint8Array(png));
  assert.equal(meta.format, "png");
  assert.equal(meta.bytes, png.length);
});

test("validateImages prefixes failures with the 1-based image index", () => {
  const metas = validateImages([makePng(), makeJpeg(), makeGif({ frames: 2 })]);
  assert.deepEqual(metas.map((meta) => meta.format), ["png", "jpeg", "gif"]);

  assert.throws(
    () => validateImages([makePng(), Buffer.from([0x00, 0x01, 0x02])]),
    (error) => {
      assert.ok(error instanceof ImageIntegrityError);
      assert.match(error.message, /^image 2\/2: /);
      return true;
    },
  );
});
