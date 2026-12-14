// Small pictures for tests: real files a browser can draw, and the metadata a
// phone writes into a photo, so a test can watch it go.

import { crc32, deflateSync } from 'node:zlib';

/** A 16 x 12 JPEG as macOS writes one: JFIF, Exif and Photoshop parts before the picture. */
export const TEST_JPEG: Uint8Array = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAEKADAAQAAAABAAAADAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgADAAQAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICBAICBAYEBAQGCAYGBgYICggICAgICgwKCgoKCgoMDAwMDAwMDA4ODg4ODhAQEBAQEhISEhISEhISEv/bAEMBAwMDBQQFCAQECBMNCw0TExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTE//dAAQAAf/aAAwDAQACEQMRAD8A+IfCfwU+7+5/Svpnwn8FPu/uf0r6k8KeFNF+X91X0z4T8KaL8v7qp4h4/wARrueb4PeKGL/d7/18z//Z',
  'base64',
);

/** A 16 x 12 lossless WebP, the simple kind: one VP8L chunk. */
export const TEST_WEBP: Uint8Array = Buffer.from('UklGRioAAABXRUJQVlA4TB4AAAAvD8ACALmM6H/sIqL/ASEBYYT/dzV5IAYwJgCpyi4=', 'base64');

const pngChunk = (type: string, data: Uint8Array): Buffer => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};

/**
 * A small PNG, a different picture for each seed. With metadata, it also
 * carries a text chunk and an Exif chunk, as an editor or a phone may write.
 */
export function testPng(seed: number, metadata?: { text: string; orientation?: number }): Uint8Array {
  const width = 16;
  const height = 12;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per sample
  header[9] = 2; // RGB
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(0);
    for (let x = 0; x < width; x++) rows.push((x * 16 + seed * 37) & 255, (y * 20 + seed * 11) & 255, (seed * 53) & 255);
  }
  const extra = metadata
    ? [pngChunk('tEXt', Buffer.from(`Comment\0${metadata.text}`, 'latin1')), pngChunk('eXIf', exif({ orientation: metadata.orientation ?? 1 }))]
    : [];
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    ...extra,
    pngChunk('IDAT', deflateSync(Buffer.from(rows))),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

/** What `withPhoneMetadata` writes, so a test can look for it in the bytes. */
export const PHONE = { make: 'Phonemaker', model: 'Model 7 Pro', owner: 'Jane Example', comment: 'Shot at home' } as const;

/**
 * Exif data as a phone writes it, big-endian: the make, the model, the owner,
 * the orientation and the place, latitude 59° 56' 15" N.
 */
function exif({ orientation }: { orientation: number }): Buffer {
  const strings = [PHONE.make, PHONE.model, PHONE.owner].map((text) => Buffer.from(`${text}\0`, 'latin1'));
  const entries = 5;
  const first = 8;
  let data = first + 2 + entries * 12 + 4;
  const offsets = strings.map((text) => {
    const at = data;
    data += text.length + (text.length % 2);
    return at;
  });
  const gps = data;
  const gpsEntries = 2;
  const latitude = gps + 2 + gpsEntries * 12 + 4;
  const out = Buffer.alloc(latitude + 24);
  out.write('MM', 0, 'latin1');
  out.writeUInt16BE(42, 2);
  out.writeUInt32BE(first, 4);
  const entry = (at: number, tag: number, type: number, count: number, value: number, short = false) => {
    out.writeUInt16BE(tag, at);
    out.writeUInt16BE(type, at + 2);
    out.writeUInt32BE(count, at + 4);
    if (short) out.writeUInt16BE(value, at + 8);
    else out.writeUInt32BE(value, at + 8);
  };
  out.writeUInt16BE(entries, first);
  entry(first + 2, 0x010f, 2, strings[0]!.length, offsets[0]!);
  entry(first + 14, 0x0110, 2, strings[1]!.length, offsets[1]!);
  entry(first + 26, 0x0112, 3, 1, orientation, true);
  entry(first + 38, 0x013b, 2, strings[2]!.length, offsets[2]!);
  entry(first + 50, 0x8825, 4, 1, gps);
  strings.forEach((text, index) => text.copy(out, offsets[index]!));
  out.writeUInt16BE(gpsEntries, gps);
  out.writeUInt16BE(0x0001, gps + 2);
  out.writeUInt16BE(2, gps + 4);
  out.writeUInt32BE(2, gps + 6);
  out.write('N\0', gps + 10, 'latin1');
  entry(gps + 14, 0x0002, 5, 3, latitude);
  [59, 1, 56, 1, 15, 1].forEach((value, index) => out.writeUInt32BE(value, latitude + 4 * index));
  return out;
}

const jpegPart = (code: number, payload: Uint8Array): Buffer => {
  const head = Buffer.from([0xff, code, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
};

/**
 * A JPEG with what a phone adds to a photo: Exif with the place and the
 * device, XMP, a comment, and a video after the end of the picture.
 */
export function withPhoneMetadata(jpeg: Uint8Array, { orientation = 6 }: { orientation?: number } = {}): Uint8Array {
  const xmp = `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><exif:GPSLatitude>59,56.25N</exif:GPSLatitude><tiff:Make>${PHONE.make}</tiff:Make></x:xmpmeta>`;
  return Buffer.concat([
    jpeg.subarray(0, 2),
    jpegPart(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exif({ orientation })])),
    jpegPart(0xe1, Buffer.from(xmp, 'latin1')),
    jpegPart(0xfe, Buffer.from(PHONE.comment, 'latin1')),
    jpeg.subarray(2),
    Buffer.from('\0\0\0\x18ftypmp42 a motion photo video', 'latin1'),
  ]);
}
