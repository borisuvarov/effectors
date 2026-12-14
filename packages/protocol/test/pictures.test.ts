import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PictureError, pictureFormat, utf8, withoutMetadata } from '../src/index.js';
import { PHONE, TEST_JPEG, TEST_WEBP, testPng, withPhoneMetadata } from '../src/testing/index.js';

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const contains = (bytes: Uint8Array, needle: string) => text(bytes).includes(needle);

/** The markers of a JPEG's parts before its picture, in order. */
const jpegMarkers = (bytes: Uint8Array): number[] => {
  const markers: number[] = [];
  let at = 2;
  while (at < bytes.length && bytes[at] === 0xff) {
    const code = bytes[at + 1]!;
    markers.push(code);
    if (code === 0xda) break;
    at += 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!);
  }
  return markers;
};

const webpChunks = (bytes: Uint8Array): string[] => {
  const chunks: string[] = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    const size = Buffer.from(bytes).readUInt32LE(at + 4);
    chunks.push(text(bytes.subarray(at, at + 4)));
    at += 8 + size + (size % 2);
  }
  return chunks;
};

describe('a picture without its metadata', () => {
  it('tells pictures from other files by their first bytes', () => {
    expect(pictureFormat(TEST_JPEG)).toBe('jpeg');
    expect(pictureFormat(testPng(1))).toBe('png');
    expect(pictureFormat(TEST_WEBP)).toBe('webp');
    expect(pictureFormat(utf8('t_s,v_mV\n0,3210\n'))).toBeNull();
  });

  it('leaves a file that is not a picture as it is', () => {
    const csv = utf8('t_s,v_mV\n0,3210\n');

    expect(withoutMetadata(csv)).toBe(csv);
  });

  it('takes the place, the device, the owner, XMP, comments and a trailing video out of a JPEG', () => {
    const photo = withPhoneMetadata(TEST_JPEG);
    expect(contains(photo, PHONE.owner)).toBe(true);

    const clean = withoutMetadata(photo);

    for (const left of [PHONE.make, PHONE.model, PHONE.owner, PHONE.comment, 'xmpmeta', 'ftyp', 'Photoshop', 'JFIF']) {
      expect(contains(clean, left), left).toBe(false);
    }
    expect([...clean.subarray(-2)]).toEqual([0xff, 0xd9]);
  });

  it('keeps which way up a JPEG goes, and nothing else of its Exif', () => {
    const clean = withoutMetadata(withPhoneMetadata(TEST_JPEG, { orientation: 6 }));

    expect(jpegMarkers(clean)[0]).toBe(0xe1);
    const exif = clean.subarray(6, 4 + 0x22);
    expect(text(exif.subarray(0, 6))).toBe('Exif\0\0');
    // One entry: tag 0x0112, a SHORT, the value 6.
    expect(exif[15]).toBe(1);
    expect([...exif.subarray(16, 28)]).toEqual([0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00]);
  });

  it('writes no Exif at all for a JPEG that is already the right way up', () => {
    const clean = withoutMetadata(withPhoneMetadata(TEST_JPEG, { orientation: 1 }));

    expect(jpegMarkers(clean)).not.toContain(0xe1);
    expect(contains(clean, 'Exif')).toBe(false);
  });

  it('keeps the picture of a JPEG byte for byte', () => {
    const clean = withoutMetadata(withPhoneMetadata(TEST_JPEG));
    const scan = (bytes: Uint8Array) => text(bytes).slice(text(bytes).indexOf('\xff\xda'));

    expect(scan(clean)).toBe(scan(TEST_JPEG));
  });

  it('takes text, Exif and the rest out of a PNG and keeps the picture', () => {
    const plain = testPng(3);
    const tagged = testPng(3, { text: 'Taken at 12 Example Street' });

    const clean = withoutMetadata(tagged);

    expect(contains(clean, 'Example Street')).toBe(false);
    expect(contains(clean, 'eXIf')).toBe(false);
    expect([...clean]).toEqual([...plain]);
  });

  it('keeps which way up a PNG goes, in an eXIf chunk of its own with a right checksum', () => {
    const clean = withoutMetadata(testPng(3, { text: 'Taken at 12 Example Street', orientation: 8 }));

    expect(contains(clean, PHONE.owner)).toBe(false);
    expect(contains(clean, 'Example Street')).toBe(false);
    const view = Buffer.from(clean);
    // Signature, IHDR (13 bytes of data), then the eXIf chunk.
    const at = 8 + 12 + 13;
    expect(view.toString('latin1', at + 4, at + 8)).toBe('eXIf');
    const length = view.readUInt32BE(at);
    expect(length).toBe(26);
    expect([...view.subarray(at + 8 + 10, at + 8 + 22)]).toEqual([0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x08, 0x00, 0x00]);
    expect(view.readUInt32BE(at + 8 + length)).toBe(crc32(view.subarray(at + 4, at + 8 + length)));
  });

  it('takes Exif, XMP and the colour profile out of a WebP and turns their flags off', () => {
    const chunk = (type: string, payload: Uint8Array) => {
      const head = Buffer.alloc(8);
      head.write(type, 0, 'latin1');
      head.writeUInt32LE(payload.length, 4);
      return Buffer.concat([head, payload, Buffer.alloc(payload.length % 2)]);
    };
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x20 | 0x08 | 0x04;
    vp8x.writeUIntLE(15, 4, 3);
    vp8x.writeUIntLE(11, 7, 3);
    const body = Buffer.concat([
      Buffer.from('WEBP', 'latin1'),
      chunk('VP8X', vp8x),
      chunk('ICCP', Buffer.from('a colour profile from Phonemaker')),
      TEST_WEBP.subarray(12),
      chunk('EXIF', Buffer.from(`MM ${PHONE.owner}`)),
      chunk('XMP ', Buffer.from('<x:xmpmeta>GPS</x:xmpmeta>')),
    ]);
    const head = Buffer.alloc(8);
    head.write('RIFF', 0, 'latin1');
    head.writeUInt32LE(body.length, 4);

    const clean = withoutMetadata(Buffer.concat([head, body, Buffer.from('trailing bytes')]));

    expect(webpChunks(clean)).toEqual(['VP8X', 'VP8L']);
    expect(clean[20]).toBe(0);
    expect(Buffer.from(clean).readUInt32LE(4)).toBe(clean.length - 8);
    expect(contains(clean, PHONE.owner)).toBe(false);
  });

  it('gives back the same bytes when cleaning what is already clean', () => {
    for (const picture of [
      withPhoneMetadata(TEST_JPEG),
      withPhoneMetadata(TEST_JPEG, { orientation: 1 }),
      TEST_JPEG,
      testPng(5, { text: 'x' }),
      testPng(5, { text: 'x', orientation: 6 }),
      TEST_WEBP,
    ]) {
      const once = withoutMetadata(picture);

      expect([...withoutMetadata(once)]).toEqual([...once]);
    }
  });

  it.each([
    ['a JPEG cut short', TEST_JPEG.subarray(0, TEST_JPEG.length - 40), /ends inside the picture/],
    ['a JPEG with no picture', Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), /holds no picture/],
    ['a JPEG with a part of an unknown kind', Uint8Array.of(0xff, 0xd8, 0xff, 0xf7, 0x00, 0x02, 0xff, 0xd9), /does not take/],
    ['a PNG cut short', testPng(1).subarray(0, 40), /ends before its end chunk|longer than the file/],
    ['a PNG that does not start with its header', Uint8Array.of(...testPng(1).subarray(0, 8), 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0), /does not start with its header/],
    ['a WebP shorter than its header says', TEST_WEBP.subarray(0, 30), /shorter than its header says/],
  ])('refuses %s', (_name, bytes, message) => {
    expect(() => withoutMetadata(bytes)).toThrow(PictureError);
    expect(() => withoutMetadata(bytes)).toThrow(message);
  });
});

describe('a picture of very many parts', () => {
  const MOST = 65_536;
  const repeated = (times: number, part: Uint8Array) => Buffer.alloc(times * part.length, part);

  /** A JPEG of `parts` parts after its start: `part` over and over, then a frame, a scan and the end. */
  const jpeg = (parts: number, part: number[]) =>
    Buffer.concat([Buffer.from([0xff, 0xd8]), repeated(parts - 3, Uint8Array.from(part)), Buffer.from([0xff, 0xc0, 0, 2, 0xff, 0xda, 0, 2, 0xff, 0xd9])]);

  /** A PNG of `chunks` chunks: its header, empty chunks of a type, its picture and its end. */
  const png = (chunks: number, type: string) => {
    const empty = Buffer.alloc(12);
    empty.write(type, 4, 'latin1');
    empty.writeUInt32BE(crc32(Buffer.from(type, 'latin1')), 8);
    const plain = testPng(1);
    return Buffer.concat([plain.subarray(0, 8 + 12 + 13), repeated(chunks - 3, empty), plain.subarray(8 + 12 + 13)]);
  };

  /** A WebP of `chunks` chunks: empty chunks of a type, then its picture. */
  const webp = (chunks: number, type: string) => {
    const empty = Buffer.alloc(8);
    empty.write(type, 0, 'latin1');
    const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), repeated(chunks - 1, empty), TEST_WEBP.subarray(12)]);
    const head = Buffer.alloc(8);
    head.write('RIFF', 0, 'latin1');
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body]);
  };

  it.each([
    ['JPEG of kept parts', (count: number) => jpeg(count, [0xff, 0xdb, 0x00, 0x02])],
    ['JPEG of dropped parts', (count: number) => jpeg(count, [0xff, 0xfe, 0x00, 0x02])],
    ['PNG of kept chunks', (count: number) => png(count, 'IDAT')],
    ['PNG of dropped chunks', (count: number) => png(count, 'tEXt')],
    ['WebP of kept chunks', (count: number) => webp(count, 'ANIM')],
    ['WebP of dropped chunks', (count: number) => webp(count, 'EXIF')],
  ])('takes a %s up to the most there may be, and refuses one more', (_name, picture) => {
    const once = withoutMetadata(picture(MOST));
    expect(Buffer.from(withoutMetadata(once)).equals(Buffer.from(once))).toBe(true);

    const more = picture(MOST + 1);
    expect(() => withoutMetadata(more)).toThrow(PictureError);
    expect(() => withoutMetadata(more)).toThrow(/more than 65536 (parts|chunks)/);
  });
});
