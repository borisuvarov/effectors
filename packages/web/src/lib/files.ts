// Files on their way in (picked for a result) and out (downloaded).

import { PICTURE_MEDIA_TYPES, PHOTO_FILE_ID, pictureFormat, toHex, withoutMetadata } from '@effectors/protocol';

/** A file the person picked, with what a result manifest says about it. */
export type PickedFile = {
  /**
   * The bytes as they were read when the file was picked, and for a JPEG,
   * PNG or WebP picture without its metadata. The hash below is of these
   * bytes and the upload sends these bytes: the file on disk may change
   * afterwards, and what the chain commits to must not.
   */
  file: Blob;
  name: string;
  size: number;
  mediaType: string;
  sha256: string;
  /** `id` of the result file in the protocol this file answers; null for an extra file. */
  answers: string | null;
};

const mediaTypeOf = (file: File): string =>
  /^[\x21-\x7e]{1,100}$/.test(file.type) ? file.type : 'application/octet-stream';

/** The file is not a picture this site can take the metadata out of, and it was picked as a photo. */
export class NotAPhoto extends Error {}

/**
 * Reads a picked file. A JPEG, PNG or WebP picture loses its metadata here,
 * before it is hashed: the place, the time and the device never leave this
 * browser. Throws `NotAPhoto` for a photo of the work that is not one of
 * those three, and `PictureError` for a picture that cannot be read.
 */
export async function pickFile(file: File, answers: string | null): Promise<PickedFile> {
  // One reading of the disk, used for both the hash and the copy that is kept.
  const read = new Uint8Array(await file.arrayBuffer());
  const format = pictureFormat(read);
  if (answers === PHOTO_FILE_ID && format === null) {
    throw new NotAPhoto(`"${file.name}" is not a JPEG, PNG or WebP photo. Take the photo again in one of these, or export it as JPEG.`);
  }
  const bytes = withoutMetadata(read) as Uint8Array<ArrayBuffer>;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const mediaType = format === null ? mediaTypeOf(file) : PICTURE_MEDIA_TYPES[format];
  return {
    file: new Blob([bytes], { type: mediaType }),
    name: file.name,
    size: bytes.byteLength,
    mediaType,
    sha256: toHex(new Uint8Array(digest)),
    answers,
  };
}

/**
 * Hands bytes to the browser as a download. The type is always the neutral
 * one: these bytes came from a stranger, and must never open as a page of
 * this site.
 */
export function saveBytes(name: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
