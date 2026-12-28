#!/usr/bin/env node

import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { crc32, inflateSync } from "node:zlib";

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** @type {ReadonlyMap<number, number>} */
const channelsByColorType = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
]);
/** @type {ReadonlyMap<number, ReadonlySet<number>>} */
const bitDepthsByColorType = new Map([
  [0, new Set([1, 2, 4, 8, 16])],
  [2, new Set([8, 16])],
  [3, new Set([1, 2, 4, 8])],
  [4, new Set([8, 16])],
  [6, new Set([8, 16])],
]);

/**
 * @param {string} file
 * @param {string} message
 * @returns {never}
 */
function fail(file, message) {
  throw new Error(`${file}: ${message}`);
}

/**
 * @param {number} length
 * @param {number} start
 * @param {number} step
 * @returns {number}
 */
function passLength(length, start, step) {
  return length <= start ? 0 : Math.ceil((length - start) / step);
}

/**
 * @param {string} file
 * @param {Buffer} decoded
 * @param {number} startOffset
 * @param {number} rows
 * @param {number} rowBytes
 * @returns {number}
 */
function inspectRows(file, decoded, startOffset, rows, rowBytes) {
  let offset = startOffset;
  for (let row = 0; row < rows; row += 1) {
    if (offset >= decoded.length) {
      fail(file, "decoded scanline data is truncated");
    }
    const filter = decoded[offset];
    if (filter === undefined || filter > 4) {
      fail(file, `invalid PNG filter ${String(filter)} on decoded row ${row + 1}`);
    }
    offset += 1 + rowBytes;
    if (offset > decoded.length) {
      fail(file, "decoded scanline data is truncated");
    }
  }
  return offset;
}

/**
 * @param {string} file
 * @param {Buffer} bytes
 * @param {number} offset
 * @returns {{ type: string, length: number, dataStart: number, dataEnd: number, chunkEnd: number }}
 */
function readPngChunk(file, bytes, offset) {
  if (bytes.length - offset < 12) {
    fail(file, "truncated PNG chunk header");
  }
  const length = bytes.readUInt32BE(offset);
  const typeStart = offset + 4;
  const dataStart = offset + 8;
  const dataEnd = dataStart + length;
  const chunkEnd = dataEnd + 4;
  if (chunkEnd > bytes.length) {
    fail(file, "truncated PNG chunk data");
  }
  const type = bytes.toString("ascii", typeStart, dataStart);
  const expectedCrc = bytes.readUInt32BE(dataEnd);
  const actualCrc = crc32(bytes.subarray(typeStart, dataEnd)) >>> 0;
  if (actualCrc !== expectedCrc) {
    fail(file, `${type} chunk CRC mismatch`);
  }
  return { type, length, dataStart, dataEnd, chunkEnd };
}

/**
 * @param {string} file
 * @param {Buffer} bytes
 * @returns {{ header: Buffer, imageData: Buffer[] }}
 */
function parsePngChunks(file, bytes) {
  let offset = 8;
  let chunkIndex = 0;
  /** @type {Buffer | undefined} */
  let header;
  let sawEnd = false;
  /** @type {Buffer[]} */
  const imageData = [];

  while (offset < bytes.length) {
    const chunk = readPngChunk(file, bytes, offset);
    if (chunk.type === "IHDR") {
      if (chunkIndex !== 0 || header || chunk.length !== 13) {
        fail(file, chunk.length !== 13 ? "IHDR must contain 13 bytes" : "IHDR must be the first and only header chunk");
      }
      header = Buffer.from(bytes.subarray(chunk.dataStart, chunk.dataEnd));
    } else if (chunk.type === "IDAT") {
      if (!header) {
        fail(file, "IDAT appears before IHDR");
      }
      imageData.push(Buffer.from(bytes.subarray(chunk.dataStart, chunk.dataEnd)));
    } else if (chunk.type === "IEND") {
      if (chunk.length !== 0) {
        fail(file, "IEND must be empty");
      }
      sawEnd = true;
      offset = chunk.chunkEnd;
      break;
    }
    offset = chunk.chunkEnd;
    chunkIndex += 1;
  }

  if (!header) {
    fail(file, "missing IHDR chunk");
  }
  if (imageData.length === 0) {
    fail(file, "missing IDAT chunk");
  }
  if (!sawEnd) {
    fail(file, "missing IEND chunk");
  }
  if (offset !== bytes.length) {
    fail(file, "unexpected bytes after IEND");
  }
  return { header, imageData };
}

/**
 * @param {string} file
 * @param {Buffer} header
 * @returns {{ width: number, height: number, bitsPerPixel: number, interlace: number }}
 */
function parsePngHeader(file, header) {
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const bitDepth = header[8];
  const colorType = header[9];
  const compression = header[10];
  const filterMethod = header[11];
  const interlace = header[12];
  if (width === 0 || height === 0) {
    fail(file, "width and height must be positive");
  }
  const channels = colorType === undefined ? undefined : channelsByColorType.get(colorType);
  const allowedDepths = colorType === undefined ? undefined : bitDepthsByColorType.get(colorType);
  if (channels === undefined || allowedDepths === undefined) {
    fail(file, `unsupported color type ${String(colorType)}`);
  }
  if (bitDepth === undefined || !allowedDepths.has(bitDepth)) {
    fail(file, `invalid bit depth ${String(bitDepth)} for color type ${String(colorType)}`);
  }
  if (compression !== 0 || filterMethod !== 0) {
    fail(file, "unsupported compression or filter method");
  }
  if (interlace !== 0 && interlace !== 1) {
    fail(file, `invalid interlace method ${String(interlace)}`);
  }
  return { width, height, bitsPerPixel: channels * bitDepth, interlace };
}

/**
 * @param {string} file
 * @returns {{ width: number, height: number }}
 */
export function verifyPng(file) {
  const bytes = readFileSync(file);
  if (bytes.length < signature.length || !bytes.subarray(0, 8).equals(signature)) {
    fail(file, "invalid PNG signature");
  }

  const { header, imageData } = parsePngChunks(file, bytes);
  const { width, height, bitsPerPixel, interlace } = parsePngHeader(file, header);

  /** @type {Buffer} */
  let decoded;
  try {
    decoded = inflateSync(Buffer.concat(imageData));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(file, `IDAT stream cannot be fully inflated: ${message}`);
  }

  let decodedOffset = 0;
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
    decodedOffset = inspectRows(file, decoded, decodedOffset, height, rowBytes);
  } else {
    /** @type {readonly (readonly [number, number, number, number])[]} */
    const passes = [
      [0, 0, 8, 8],
      [4, 0, 8, 8],
      [0, 4, 4, 8],
      [2, 0, 4, 4],
      [0, 2, 2, 4],
      [1, 0, 2, 2],
      [0, 1, 1, 2],
    ];
    for (const [startX, startY, stepX, stepY] of passes) {
      const passWidth = passLength(width, startX, stepX);
      const passHeight = passLength(height, startY, stepY);
      if (passWidth === 0 || passHeight === 0) {
        continue;
      }
      const rowBytes = Math.ceil((passWidth * bitsPerPixel) / 8);
      decodedOffset = inspectRows(file, decoded, decodedOffset, passHeight, rowBytes);
    }
  }

  if (decodedOffset !== decoded.length) {
    fail(file, `decoded byte count mismatch: consumed ${decodedOffset}, found ${decoded.length}`);
  }

  return { width, height };
}

/** @returns {boolean} */
function isEntrypoint() {
  if (process.argv[1] === undefined || process.argv[1].length === 0) {
    return false;
  }
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  if (process.argv.length < 3) {
    process.stderr.write("Usage: node verify_png.mjs IMAGE.png [IMAGE.png ...]\n");
    process.exit(2);
  }
  try {
    for (const file of process.argv.slice(2)) {
      const { width, height } = verifyPng(file);
      process.stdout.write(`${width} ${height}\t${file}\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`verify_png.mjs: ${message}\n`);
    process.exit(1);
  }
}
