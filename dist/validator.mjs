// Byte-level integrity verification for every asset type the provider can
// return: PNG, JPEG, WebP, GIF and SVG.
//
// Contract:
//   detectFormat(buf)                  -> "png"|"jpeg"|"webp"|"gif"|"svg"|null
//   parseDimensions(buf, format?)      -> { width, height } | null
//   validateAsset(buf)                 -> { format, mimeType, width, height, bytes, frameCount }
//   validateImages(blobs)              -> metadata[]
//   sniffExtension(buf)                -> "png"|"jpg"|"webp"|"gif"|"svg"|null
//   ImageIntegrityError                -> thrown for truncated/corrupt/injected content
//   MIME_TYPES / EXTENSIONS            -> format lookup tables
//
// The returned metadata is the single source of truth for file extensions and
// MIME types used by store.mjs and the MCP resource reader.

import zlib from "node:zlib";

export const MIME_TYPES = Object.freeze({
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
});

export const EXTENSIONS = Object.freeze({
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  gif: "gif",
  svg: "svg",
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
const MAX_DIMENSION = 1_000_000;
const MAX_INFLATED_BYTES = 512 * 1024 * 1024;

export class ImageIntegrityError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ImageIntegrityError";
    this.code = options.code || "IMAGE_INTEGRITY";
  }
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === "string") return Buffer.from(input, "utf8");
  throw new TypeError("Expected a Buffer, Uint8Array or string");
}

function ascii(buf, start, end) {
  return buf.toString("latin1", start, end);
}

function decodeSvgText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString("utf16le", 2);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    if (swapped.length % 2 === 1) return null;
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.toString("utf8", 3);
  }
  const head = buf.subarray(0, Math.min(buf.length, 1024));
  let nulOdd = 0;
  let nulEven = 0;
  for (let i = 0; i < head.length; i += 1) {
    if (head[i] === 0) {
      if (i % 2 === 0) nulEven += 1;
      else nulOdd += 1;
    }
  }
  if (nulOdd > head.length / 4 && nulOdd > nulEven * 2) return buf.toString("utf16le");
  return buf.toString("utf8");
}

/** Sniff the container format from magic bytes / text root element. */
export function detectFormat(input) {
  const buf = toBuffer(input);
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (
    buf.length >= 12
    && ascii(buf, 0, 4) === "RIFF"
    && ascii(buf, 8, 12) === "WEBP"
  ) return "webp";
  if (buf.length >= 6) {
    const head = ascii(buf, 0, 6);
    if (head === "GIF87a" || head === "GIF89a") return "gif";
  }
  const text = decodeSvgText(buf);
  if (text && /<svg[\s>]/i.test(text)) return "svg";
  return null;
}

/** Extension matching the real bytes (never trust the requested format). */
export function sniffExtension(input) {
  const format = detectFormat(input);
  return format ? EXTENSIONS[format] : null;
}

function validatePng(buf) {
  if (buf.length < 8 + 12 + 13 + 12) {
    throw new ImageIntegrityError("PNG is truncated: file is too short to contain IHDR/IDAT/IEND");
  }
  let pos = 8;
  let sawIhdr = false;
  let sawIend = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  let chunkIndex = 0;

  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    if (length > 0x7fffffff) throw new ImageIntegrityError("PNG chunk length is invalid");
    const type = ascii(buf, pos + 4, pos + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new ImageIntegrityError("PNG chunk type is not four ASCII letters");
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new ImageIntegrityError(
        `PNG is truncated inside ${type} (declares ${length} bytes, only ${Math.max(0, buf.length - dataStart)} available)`,
      );
    }
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = zlib.crc32(buf.subarray(pos + 4, dataEnd)) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new ImageIntegrityError(`PNG CRC mismatch in ${type} chunk`);
    }
    if (chunkIndex === 0 && type !== "IHDR") {
      throw new ImageIntegrityError(`PNG must start with IHDR, found ${type}`);
    }
    if (type === "IHDR") {
      if (sawIhdr) throw new ImageIntegrityError("PNG has more than one IHDR chunk");
      if (length !== 13) throw new ImageIntegrityError(`PNG IHDR has invalid length ${length}`);
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      const compression = buf[dataStart + 10];
      const filtering = buf[dataStart + 11];
      interlace = buf[dataStart + 12];
      if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION) {
        throw new ImageIntegrityError(`PNG has invalid dimensions ${width}x${height}`);
      }
      if (![1, 2, 4, 8, 16].includes(bitDepth)) {
        throw new ImageIntegrityError(`PNG has invalid bit depth ${bitDepth}`);
      }
      if (![0, 2, 3, 4, 6].includes(colorType)) {
        throw new ImageIntegrityError(`PNG has invalid color type ${colorType}`);
      }
      if (compression !== 0 || filtering !== 0) {
        throw new ImageIntegrityError("PNG uses an unsupported compression or filtering method");
      }
      if (interlace !== 0 && interlace !== 1) {
        throw new ImageIntegrityError(`PNG has invalid interlace method ${interlace}`);
      }
      sawIhdr = true;
    } else if (type === "IDAT") {
      idat.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      if (length !== 0) throw new ImageIntegrityError("PNG IEND chunk must be empty");
      sawIend = true;
      pos = dataEnd + 4;
      break;
    }
    pos = dataEnd + 4;
    chunkIndex += 1;
  }

  if (!sawIhdr) throw new ImageIntegrityError("PNG is missing the IHDR chunk");
  if (idat.length === 0) throw new ImageIntegrityError("PNG contains no IDAT pixel data");
  if (!sawIend) throw new ImageIntegrityError("PNG is truncated: missing IEND chunk");

  const expectedRaw = interlace === 0 && PNG_CHANNELS[colorType]
    ? height * (1 + Math.ceil((width * PNG_CHANNELS[colorType] * bitDepth) / 8))
    : 0;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), {
      maxOutputLength: expectedRaw > 0 ? Math.max(expectedRaw, 1) : MAX_INFLATED_BYTES,
    });
  } catch (error) {
    throw new ImageIntegrityError(`PNG IDAT stream is corrupt: ${error.message}`, { cause: error });
  }
  if (expectedRaw > 0 && raw.length !== expectedRaw) {
    throw new ImageIntegrityError(
      `PNG pixel data is incomplete: expected ${expectedRaw} bytes, decompressed ${raw.length}`,
    );
  }
  if (raw.length === 0) throw new ImageIntegrityError("PNG IDAT stream decompressed to zero bytes");
  return { width, height, frameCount: 1 };
}

function validateJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new ImageIntegrityError("JPEG is missing the SOI marker");
  }
  let end = buf.length;
  while (end > 2 && buf[end - 1] === 0) end -= 1;
  if (end < 2 || buf[end - 1] !== 0xd9 || buf[end - 2] !== 0xff) {
    throw new ImageIntegrityError("JPEG is truncated: missing EOI marker");
  }

  let pos = 2;
  let sof = null;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    const marker = buf[pos + 1];
    if (marker === 0xff) {
      pos += 1;
      continue;
    }
    if (marker === 0x00) {
      pos += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    if (pos + 4 > buf.length) throw new ImageIntegrityError("JPEG segment table is truncated");
    const length = buf.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > buf.length) {
      throw new ImageIntegrityError("JPEG segment table is truncated");
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (length < 8) throw new ImageIntegrityError("JPEG SOF segment is too short");
      const precision = buf[pos + 4];
      const height = buf.readUInt16BE(pos + 5);
      const width = buf.readUInt16BE(pos + 7);
      if (!width || !height) throw new ImageIntegrityError(`JPEG has invalid dimensions ${width}x${height}`);
      if (precision !== 8 && precision !== 12 && precision !== 16) {
        throw new ImageIntegrityError(`JPEG has invalid sample precision ${precision}`);
      }
      sof = { width, height };
      break;
    }
    if (marker === 0xda) break;
    pos += 2 + length;
  }
  if (!sof) throw new ImageIntegrityError("JPEG contains no frame header (SOF)");
  return { ...sof, frameCount: 1 };
}

function parseVp8Chunk(buf, start, size) {
  if (size < 10) throw new ImageIntegrityError("WebP VP8 chunk is too short");
  if (buf[start + 3] !== 0x9d || buf[start + 4] !== 0x01 || buf[start + 5] !== 0x2a) {
    throw new ImageIntegrityError("WebP VP8 start code is invalid");
  }
  const width = buf.readUInt16LE(start + 6) & 0x3fff;
  const height = buf.readUInt16LE(start + 8) & 0x3fff;
  if (!width || !height) throw new ImageIntegrityError("WebP VP8 frame has invalid dimensions");
  return { width, height };
}

function parseVp8lChunk(buf, start, size) {
  if (size < 5) throw new ImageIntegrityError("WebP VP8L chunk is too short");
  if (buf[start] !== 0x2f) throw new ImageIntegrityError("WebP VP8L signature is invalid");
  const bits = buf.readUInt32LE(start + 1);
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  if (!width || !height) throw new ImageIntegrityError("WebP VP8L frame has invalid dimensions");
  return { width, height };
}

function parseVp8xChunk(buf, start, size) {
  if (size < 10) throw new ImageIntegrityError("WebP VP8X chunk is too short");
  const width = 1 + buf.readUIntLE(start + 4, 3);
  const height = 1 + buf.readUIntLE(start + 7, 3);
  if (!width || !height) throw new ImageIntegrityError("WebP VP8X canvas has invalid dimensions");
  return { width, height };
}

function validateWebp(buf) {
  if (buf.length < 12 || ascii(buf, 0, 4) !== "RIFF" || ascii(buf, 8, 12) !== "WEBP") {
    throw new ImageIntegrityError("WebP is missing the RIFF/WEBP header");
  }
  const declared = buf.readUInt32LE(4) + 8;
  if (declared !== buf.length) {
    throw new ImageIntegrityError(`WebP length mismatch: header declares ${declared} bytes, got ${buf.length}`);
  }
  let pos = 12;
  let dimensions = null;
  let frameCount = 0;
  while (pos + 8 <= buf.length) {
    const fourcc = ascii(buf, pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new ImageIntegrityError(`WebP ${fourcc} chunk is truncated`);
    if (fourcc === "VP8X") dimensions = parseVp8xChunk(buf, dataStart, size);
    else if (fourcc === "VP8 " && !dimensions) dimensions = parseVp8Chunk(buf, dataStart, size);
    else if (fourcc === "VP8L" && !dimensions) dimensions = parseVp8lChunk(buf, dataStart, size);
    else if (fourcc === "ANMF") frameCount += 1;
    pos = dataEnd + (size % 2);
  }
  if (!dimensions) throw new ImageIntegrityError("WebP contains no VP8/VP8L/VP8X frame");
  return { ...dimensions, frameCount: frameCount > 0 ? frameCount : 1 };
}

function skipGifSubBlocks(buf, start) {
  let pos = start;
  while (pos < buf.length) {
    const size = buf[pos];
    pos += 1;
    if (size === 0) return pos;
    if (pos + size > buf.length) return -1;
    pos += size;
  }
  return -1;
}

function validateGif(buf) {
  if (buf.length < 13) throw new ImageIntegrityError("GIF is too short");
  const header = ascii(buf, 0, 6);
  if (header !== "GIF87a" && header !== "GIF89a") {
    throw new ImageIntegrityError("GIF is missing the GIF87a/GIF89a header");
  }
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height) throw new ImageIntegrityError(`GIF has invalid dimensions ${width}x${height}`);

  const packed = buf[10];
  let pos = 13;
  if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
  if (pos > buf.length) throw new ImageIntegrityError("GIF global color table is truncated");

  let frames = 0;
  let sawTrailer = false;
  while (pos < buf.length) {
    const block = buf[pos];
    if (block === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (block === 0x2c) {
      if (pos + 10 > buf.length) throw new ImageIntegrityError("GIF image descriptor is truncated");
      const imagePacked = buf[pos + 9];
      const imageWidth = buf.readUInt16LE(pos + 5);
      const imageHeight = buf.readUInt16LE(pos + 7);
      if (!imageWidth || !imageHeight) throw new ImageIntegrityError("GIF frame has invalid dimensions");
      pos += 10;
      if (imagePacked & 0x80) pos += 3 * (1 << ((imagePacked & 0x07) + 1));
      if (pos >= buf.length) throw new ImageIntegrityError("GIF frame data is truncated");
      pos += 1; // LZW minimum code size
      pos = skipGifSubBlocks(buf, pos);
      if (pos < 0) throw new ImageIntegrityError("GIF frame data is truncated");
      frames += 1;
      continue;
    }
    if (block === 0x21) {
      if (pos + 2 > buf.length) throw new ImageIntegrityError("GIF extension block is truncated");
      pos = skipGifSubBlocks(buf, pos + 2);
      if (pos < 0) throw new ImageIntegrityError("GIF extension block is truncated");
      continue;
    }
    if (block === 0x00) {
      pos += 1;
      continue;
    }
    throw new ImageIntegrityError(`GIF contains an unexpected block 0x${block.toString(16).padStart(2, "0")}`);
  }
  if (!sawTrailer) throw new ImageIntegrityError("GIF is truncated: missing 0x3B trailer");
  for (let index = pos + 1; index < buf.length; index += 1) {
    if (buf[index] !== 0x00) {
      throw new ImageIntegrityError("GIF has non-padding data after the 0x3B trailer");
    }
  }
  if (frames === 0) throw new ImageIntegrityError("GIF contains no image frames");
  return { width, height, frameCount: frames };
}

function parseSvgLength(value) {
  if (value === undefined || value === null) return null;
  const match = /^\s*([0-9]*\.?[0-9]+)\s*(px|pt|pc|mm|cm|in)?\s*$/i.exec(String(value));
  if (!match) return null;
  const number = Number.parseFloat(match[1]);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function svgRootAttributes(text) {
  const root = /<svg\b([^>]*)>/i.exec(text);
  return root ? root[1] : null;
}

function validateSvg(input) {
  const buf = toBuffer(input);
  const text = decodeSvgText(buf);
  if (typeof text !== "string" || text.includes("\u0000")) {
    throw new ImageIntegrityError("SVG is not valid UTF-8/UTF-16 text");
  }
  const trimmed = text.trim();
  if (!trimmed) throw new ImageIntegrityError("SVG is empty");
  if (/<\s*script\b/i.test(trimmed)) {
    throw new ImageIntegrityError("SVG contains a <script> element; refusing to accept it");
  }
  if (/javascript\s*:/i.test(trimmed)) {
    throw new ImageIntegrityError("SVG contains a javascript: URI; refusing to accept it");
  }
  const attrs = svgRootAttributes(trimmed);
  if (attrs === null) throw new ImageIntegrityError("SVG is missing an <svg> root element");
  if (!/<\/svg\s*>/i.test(trimmed)) {
    throw new ImageIntegrityError("SVG is missing the closing </svg> tag");
  }

  const widthMatch = /\bwidth\s*=\s*["']([^"']*)["']/i.exec(attrs);
  const heightMatch = /\bheight\s*=\s*["']([^"']*)["']/i.exec(attrs);
  const viewBoxMatch = /\bviewBox\s*=\s*["']\s*([-0-9.]+)[\s,]+([-0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i.exec(attrs);
  let width = widthMatch ? parseSvgLength(widthMatch[1]) : null;
  let height = heightMatch ? parseSvgLength(heightMatch[1]) : null;
  if (viewBoxMatch) {
    const viewWidth = Number.parseFloat(viewBoxMatch[3]);
    const viewHeight = Number.parseFloat(viewBoxMatch[4]);
    if (!width && Number.isFinite(viewWidth) && viewWidth > 0) width = viewWidth;
    if (!height && Number.isFinite(viewHeight) && viewHeight > 0) height = viewHeight;
  }
  return { width, height, frameCount: null };
}

/** Dimensions only, without full CRC/integrity verification. */
export function parseDimensions(input, format = detectFormat(input)) {
  const buf = toBuffer(input);
  try {
    if (format === "png") {
      if (buf.length < 24 || ascii(buf, 12, 16) !== "IHDR") return null;
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return width && height ? { width, height } : null;
    }
    if (format === "jpeg") {
      const scan = { buf, length: buf.length, pos: 2, sof: null };
      while (scan.pos + 4 <= scan.length) {
        if (scan.buf[scan.pos] !== 0xff) { scan.pos += 1; continue; }
        const marker = scan.buf[scan.pos + 1];
        if (marker === 0xff) { scan.pos += 1; continue; }
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          scan.pos += 2;
          continue;
        }
        const length = scan.buf.readUInt16BE(scan.pos + 2);
        if (length < 2) return null;
        if (JPEG_SOF_MARKERS.has(marker)) {
          if (scan.pos + 9 > scan.length) return null;
          const height = scan.buf.readUInt16BE(scan.pos + 5);
          const width = scan.buf.readUInt16BE(scan.pos + 7);
          return width && height ? { width, height } : null;
        }
        if (marker === 0xda) return null;
        scan.pos += 2 + length;
      }
      return null;
    }
    if (format === "webp") {
      if (buf.length < 12 || ascii(buf, 0, 4) !== "RIFF" || ascii(buf, 8, 12) !== "WEBP") return null;
      let pos = 12;
      while (pos + 8 <= buf.length) {
        const fourcc = ascii(buf, pos, pos + 4);
        const size = buf.readUInt32LE(pos + 4);
        const dataStart = pos + 8;
        if (dataStart + size > buf.length) return null;
        try {
          if (fourcc === "VP8X") return parseVp8xChunk(buf, dataStart, size);
          if (fourcc === "VP8 ") return parseVp8Chunk(buf, dataStart, size);
          if (fourcc === "VP8L") return parseVp8lChunk(buf, dataStart, size);
        } catch {
          return null;
        }
        pos = dataStart + size + (size % 2);
      }
      return null;
    }
    if (format === "gif") {
      if (buf.length < 10) return null;
      const header = ascii(buf, 0, 6);
      if (header !== "GIF87a" && header !== "GIF89a") return null;
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      return width && height ? { width, height } : null;
    }
    if (format === "svg") {
      const text = decodeSvgText(buf);
      const attrs = svgRootAttributes(text);
      if (attrs === null) return null;
      const widthMatch = /\bwidth\s*=\s*["']([^"']*)["']/i.exec(attrs);
      const heightMatch = /\bheight\s*=\s*["']([^"']*)["']/i.exec(attrs);
      const viewBoxMatch = /\bviewBox\s*=\s*["']\s*([-0-9.]+)[\s,]+([-0-9.]+)[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i.exec(attrs);
      let width = widthMatch ? parseSvgLength(widthMatch[1]) : null;
      let height = heightMatch ? parseSvgLength(heightMatch[1]) : null;
      if (viewBoxMatch) {
        const viewWidth = Number.parseFloat(viewBoxMatch[3]);
        const viewHeight = Number.parseFloat(viewBoxMatch[4]);
        if (!width && Number.isFinite(viewWidth) && viewWidth > 0) width = viewWidth;
        if (!height && Number.isFinite(viewHeight) && viewHeight > 0) height = viewHeight;
      }
      return width || height ? { width, height } : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Fully verify an image and return normalized metadata.
 * Throws ImageIntegrityError when the bytes are truncated, corrupt or unsafe.
 */
export function validateAsset(input) {
  const buf = toBuffer(input);
  const format = detectFormat(buf);
  if (!format) {
    const preview = buf.subarray(0, 8).toString("hex") || "empty";
    throw new ImageIntegrityError(`Unrecognized image format (first bytes: ${preview})`);
  }
  let parsed;
  if (format === "png") parsed = validatePng(buf);
  else if (format === "jpeg") parsed = validateJpeg(buf);
  else if (format === "webp") parsed = validateWebp(buf);
  else if (format === "gif") parsed = validateGif(buf);
  else parsed = validateSvg(buf);
  return {
    format,
    mimeType: MIME_TYPES[format],
    width: parsed.width ?? null,
    height: parsed.height ?? null,
    bytes: buf.length,
    frameCount: parsed.frameCount ?? null,
  };
}

/** Validate a batch, prefixing errors with the 1-based image index. */
export function validateImages(blobs) {
  return blobs.map((blob, index) => {
    try {
      return validateAsset(blob);
    } catch (error) {
      if (error instanceof ImageIntegrityError) {
        throw new ImageIntegrityError(`image ${index + 1}/${blobs.length}: ${error.message}`, { cause: error });
      }
      throw error;
    }
  });
}
