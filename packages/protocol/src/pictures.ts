// Pictures without what a camera writes into them.
//
// A photo from a phone carries more than the picture: where it was taken and
// when, the make and serial number of the device, often a small copy of the
// frame before it was cropped, and with some phones a short video after the
// end of the picture. Any of it can tell who took the photo. Every JPEG, PNG
// and WebP file on the platform is kept without it.
//
// The bytes a document lists, and so the bytes the chain commits to, are the
// cleaned ones: a client cleans a picture before hashing it. A server cleans
// whatever it receives in the same way and keeps it only if the cleaned bytes
// hash to the address they were sent to.
//
// Cleaning only drops parts of the file and never decodes the picture, so the
// same file gives the same bytes on every machine, and cleaned bytes come out
// of a second cleaning unchanged. What is kept is what a viewer needs to draw
// the picture, and, for a JPEG or a PNG, which way up it goes: browsers turn
// those two by their Exif orientation.

export type PictureFormat = 'jpeg' | 'png' | 'webp';

export const PICTURE_MEDIA_TYPES: Readonly<Record<PictureFormat, string>> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/** Bytes that start like a picture but cannot be read as one. */
export class PictureError extends Error {}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * The most parts of a JPEG, or chunks of a PNG or WebP, a picture may have,
 * kept or dropped. A server cleans whatever anyone sends it, and a file of
 * millions of parts a few bytes long would hold it for seconds. A picture
 * has far fewer, even one split into small chunks. The count is fixed, so a
 * picture cleaned once, which has no more parts than before, is taken again.
 */
const MAX_PARTS = 65_536;

const ascii = (bytes: Uint8Array, at: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + length));

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** Which picture the bytes are, by their first bytes; null for anything else. */
export function pictureFormat(bytes: Uint8Array): PictureFormat | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && PNG_SIGNATURE.every((byte, at) => bytes[at] === byte)) return 'png';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp';
  return null;
}

/**
 * The bytes of a JPEG, PNG or WebP picture without its metadata. Anything
 * else comes back as it is. Throws `PictureError` for bytes that start like
 * a picture but cannot be read as one.
 */
export function withoutMetadata(bytes: Uint8Array): Uint8Array {
  switch (pictureFormat(bytes)) {
    case 'jpeg':
      return cleanJpeg(bytes);
    case 'png':
      return cleanPng(bytes);
    case 'webp':
      return cleanWebp(bytes);
    case null:
      return bytes;
  }
}

// --- JPEG
//
// A JPEG is a list of parts, each a marker (0xFF and a code) with a length,
// and the compressed picture after each start-of-scan part. Kept: the parts
// that describe and hold the picture, and Adobe's colour note. Dropped: every
// other application part (Exif, XMP, IPTC, colour profiles, maker data,
// thumbnails), comments, and everything after the end marker. Of the Exif
// data one number survives, the orientation, written anew as the only entry.

const JPEG_KEPT = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf, // start of frame
  0xc4, // Huffman tables
  0xcc, // arithmetic coding conditions
  0xda, // start of scan
  0xdb, // quantization tables
  0xdc, // number of lines
  0xdd, // restart interval
  0xde, // hierarchical progression
  0xdf, // expand reference
]);
const JPEG_FRAME = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const APP1 = 0xe1;
const APP14 = 0xee;
const COMMENT = 0xfe;

const brokenJpeg = (what: string) => new PictureError(`The JPEG cannot be read: ${what}`);

function cleanJpeg(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(0xff, 0xd8)];
  let orientation: number | null | undefined;
  let frame = false;
  let scan = false;
  let at = 2;
  for (let count = 1; ; count++) {
    if (count > MAX_PARTS) throw brokenJpeg(`it has more than ${MAX_PARTS} parts`);
    if (at >= bytes.length) throw brokenJpeg('it ends before its end marker');
    if (bytes[at] !== 0xff) throw brokenJpeg('a part does not start where the one before it ends');
    // A marker may be preceded by any number of 0xFF fill bytes.
    while (at < bytes.length && bytes[at] === 0xff) at++;
    if (at >= bytes.length) throw brokenJpeg('it ends before its end marker');
    const code = bytes[at]!;
    at++;
    if (code === 0xd9) {
      if (!frame || !scan) throw brokenJpeg('it holds no picture');
      parts.push(Uint8Array.of(0xff, 0xd9));
      break;
    }
    if (at + 2 > bytes.length) throw brokenJpeg('it ends inside a part');
    const length = (bytes[at]! << 8) | bytes[at + 1]!;
    const end = at + length;
    if (length < 2 || end > bytes.length) throw brokenJpeg('a part is longer than the file');
    const payload = bytes.subarray(at + 2, end);

    if (JPEG_KEPT.has(code)) {
      parts.push(Uint8Array.of(0xff, code), bytes.subarray(at, end));
      if (JPEG_FRAME.has(code)) frame = true;
    } else if (code === APP1 && ascii(payload, 0, 6) === 'Exif\0\0') {
      if (orientation === undefined) orientation = orientationOf(payload.subarray(6));
    } else if (code === APP14 && payload.length === 12 && ascii(payload, 0, 5) === 'Adobe') {
      // Says how the colours were coded; without it some pictures decode in the wrong colours.
      parts.push(Uint8Array.of(0xff, code), bytes.subarray(at, end));
    } else if ((code >= 0xe0 && code <= 0xef) || code === COMMENT) {
      // Metadata: dropped.
    } else {
      throw brokenJpeg(`it has a part of a kind this platform does not take (marker 0x${code.toString(16)})`);
    }
    at = end;

    if (code === 0xda) {
      scan = true;
      // The compressed picture runs to the next marker. Inside it 0xFF is
      // followed by 0x00 or by a restart marker; anything else is a marker.
      const start = at;
      for (;;) {
        if (at >= bytes.length) throw brokenJpeg('it ends inside the picture');
        if (bytes[at] !== 0xff) {
          at++;
          continue;
        }
        let next = at + 1;
        while (next < bytes.length && bytes[next] === 0xff) next++;
        if (next >= bytes.length) throw brokenJpeg('it ends inside the picture');
        const after = bytes[next]!;
        if (after === 0x00 || (after >= 0xd0 && after <= 0xd7)) {
          at = next + 1;
          continue;
        }
        break;
      }
      parts.push(bytes.subarray(start, at));
    }
  }
  if (orientation !== undefined && orientation !== null && orientation !== 1) parts.splice(1, 0, exifWithOrientation(orientation));
  return concat(parts);
}

/** The orientation (1 to 8) in Exif data, or null when there is none to be sure of. */
function orientationOf(tiff: Uint8Array): number | null {
  if (tiff.length < 8) return null;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return null;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const u16 = (at: number) => (at + 2 <= tiff.length ? view.getUint16(at, little) : null);
  const u32 = (at: number) => (at + 4 <= tiff.length ? view.getUint32(at, little) : null);
  if (u16(2) !== 42) return null;
  const directory = u32(4);
  if (directory === null) return null;
  const count = u16(directory);
  if (count === null) return null;
  for (let index = 0; index < count; index++) {
    const entry = directory + 2 + 12 * index;
    const tag = u16(entry);
    if (tag === null) return null;
    if (tag !== 0x0112) continue;
    // A SHORT, one of them.
    if (u16(entry + 2) !== 3 || u32(entry + 4) !== 1) return null;
    const value = u16(entry + 8);
    return value !== null && value >= 1 && value <= 8 ? value : null;
  }
  return null;
}

/** Exif data that says only which way up the picture goes. */
const orientationOnly = (orientation: number): Uint8Array =>
  Uint8Array.of(
    ...[0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08], // big-endian TIFF, first directory at 8
    ...[0x00, 0x01], // one entry
    ...[0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00], // orientation, a SHORT
    ...[0x00, 0x00, 0x00, 0x00], // no next directory
  );

/** A JPEG Exif part that says only which way up the picture goes. */
const exifWithOrientation = (orientation: number): Uint8Array =>
  concat([Uint8Array.of(0xff, APP1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00), orientationOnly(orientation)]);

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** The CRC-32 a PNG chunk ends with. */
const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A PNG eXIf chunk that says only which way up the picture goes. */
const pngExifWithOrientation = (orientation: number): Uint8Array => {
  const body = concat([Uint8Array.of(0x65, 0x58, 0x49, 0x66), orientationOnly(orientation)]); // "eXIf"
  const chunk = new Uint8Array(8 + body.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, body.length - 4);
  chunk.set(body, 4);
  view.setUint32(4 + body.length, crc32(body));
  return chunk;
};

// --- PNG
//
// A PNG is a list of chunks. Kept: the ones that hold or describe the picture,
// animation included. Dropped: text (where XMP lives too), Exif, the time,
// colour profiles and every other ancillary chunk, and anything after the end.
// Of the Exif data the orientation survives, written anew as the only entry.

const PNG_KEPT = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'sBIT', 'sRGB', 'cICP', 'acTL', 'fcTL', 'fdAT']);

const brokenPng = (what: string) => new PictureError(`The PNG cannot be read: ${what}`);

function cleanPng(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let orientation: number | null | undefined;
  let picture = false;
  let at = 8;
  for (let count = 1; ; count++) {
    if (count > MAX_PARTS) throw brokenPng(`it has more than ${MAX_PARTS} chunks`);
    if (at + 12 > bytes.length) throw brokenPng('it ends before its end chunk');
    const length = view.getUint32(at);
    const type = ascii(bytes, at + 4, 4);
    const end = at + 12 + length;
    if (end > bytes.length) throw brokenPng('a chunk is longer than the file');
    if (!/^[A-Za-z]{4}$/.test(type)) throw brokenPng('a chunk has no name');
    if (at === 8 && type !== 'IHDR') throw brokenPng('it does not start with its header');
    if (PNG_KEPT.has(type)) {
      parts.push(bytes.subarray(at, end));
      if (type === 'IDAT') picture = true;
    } else if (type === 'eXIf') {
      const data = bytes.subarray(at + 8, end - 4);
      if (orientation === undefined) orientation = orientationOf(ascii(data, 0, 6) === 'Exif\0\0' ? data.subarray(6) : data);
    } else if (type[0]! < 'a') {
      // A critical chunk no viewer can do without, of a kind this platform does not know.
      throw brokenPng(`it has a chunk of a kind this platform does not take ("${type}")`);
    }
    at = end;
    if (type === 'IEND') break;
  }
  if (!picture) throw brokenPng('it holds no picture');
  // Right after the header, where a second cleaning finds it and writes it again in the same place.
  if (orientation !== undefined && orientation !== null && orientation !== 1) parts.splice(2, 0, pngExifWithOrientation(orientation));
  return concat(parts);
}

// --- WebP
//
// A WebP is a RIFF file of chunks. Kept: the ones that hold the picture, its
// transparency and animation, and the extended header with its flags for
// Exif, XMP and a colour profile turned off. Dropped: those three and any
// other chunk, and anything after the end the RIFF header gives.

const WEBP_KEPT = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF']);
const WEBP_PICTURE = new Set(['VP8 ', 'VP8L', 'ANMF']);
const VP8X_METADATA = 0x20 | 0x08 | 0x04; // colour profile, Exif, XMP

const brokenWebp = (what: string) => new PictureError(`The WebP cannot be read: ${what}`);

function cleanWebp(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = 8 + view.getUint32(4, true);
  if (end > bytes.length || end < 12) throw brokenWebp('it is shorter than its header says');
  const parts: Uint8Array[] = [];
  let picture = false;
  let at = 12;
  for (let count = 1; at < end; count++) {
    if (count > MAX_PARTS) throw brokenWebp(`it has more than ${MAX_PARTS} chunks`);
    if (at + 8 > end) throw brokenWebp('it ends inside a chunk');
    const type = ascii(bytes, at, 4);
    const size = view.getUint32(at + 4, true);
    const next = at + 8 + size + (size % 2);
    if (next > end) throw brokenWebp('a chunk is longer than the file');
    if (WEBP_KEPT.has(type)) {
      const chunk = bytes.slice(at, next);
      if (type === 'VP8X') {
        if (size < 10) throw brokenWebp('its extended header is too short');
        chunk[8] = chunk[8]! & ~VP8X_METADATA;
      }
      // The padding byte of an odd-sized chunk carries nothing.
      if (size % 2 === 1) chunk[chunk.length - 1] = 0;
      parts.push(chunk);
      if (WEBP_PICTURE.has(type)) picture = true;
    }
    at = next;
  }
  if (!picture) throw brokenWebp('it holds no picture');
  const body = concat(parts);
  const header = new Uint8Array(12);
  header.set([0x52, 0x49, 0x46, 0x46]); // "RIFF"
  new DataView(header.buffer).setUint32(4, 4 + body.length, true);
  header.set([0x57, 0x45, 0x42, 0x50], 8); // "WEBP"
  return concat([header, body]);
}
