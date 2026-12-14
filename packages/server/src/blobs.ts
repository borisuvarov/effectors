// File bytes on disk, addressed by their SHA-256.
//
// A file arrives as a stream. It is written to a temporary file while it is
// hashed and counted, and takes its final name only if both the hash and the
// size are the expected ones.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, type ReadStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class BlobMismatch extends Error {}

/** The disk ran short of the room the server keeps free while a file was being written. */
export class NoRoom extends Error {}

/** How many bytes are written between two looks at the free disk space. */
const ROOM_CHECK_BYTES = 1024 * 1024;

export class BlobStore {
  private counter = 0;

  /**
   * `hasRoom` says whether the disk still has the room the server keeps free.
   * It is asked before the first byte of a file is written and after every
   * MiB, so files written at once can go past that room by a MiB each, not by
   * their whole length.
   */
  constructor(
    private readonly dir: string,
    private readonly hasRoom: () => boolean = () => true,
  ) {
    mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  }

  /** A check to run on each chunk: false once the disk has run short. */
  private roomWatch(): (bytes: number) => boolean {
    let unchecked = ROOM_CHECK_BYTES;
    return (bytes) => {
      unchecked += bytes;
      if (unchecked < ROOM_CHECK_BYTES) return true;
      unchecked = 0;
      return this.hasRoom();
    };
  }

  private pathOf(hash: string): string {
    return path.join(this.dir, hash.slice(0, 2), hash);
  }

  /**
   * Stores a stream under `hash` and returns its length. Stops reading as soon
   * as the stream is longer than `maxSize`, and throws `BlobMismatch` when
   * what arrived is not the expected file.
   */
  async put(hash: string, maxSize: number, source: Readable): Promise<number> {
    const temporary = this.temporary();
    const digest = createHash('sha256');
    const room = this.roomWatch();
    let received = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > maxSize) {
          done(new BlobMismatch(`the file is longer than ${maxSize} bytes`));
          return;
        }
        if (!room(chunk.length)) {
          done(new NoRoom('the disk is short of the room kept free'));
          return;
        }
        digest.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, createWriteStream(temporary, { flags: 'wx' }));
      if (digest.digest('hex') !== hash) throw new BlobMismatch('the bytes do not hash to the address they were sent to');
      mkdirSync(path.dirname(this.pathOf(hash)), { recursive: true });
      await rename(temporary, this.pathOf(hash));
      return received;
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /**
   * Writes a stream to a temporary file of its own and returns the file's
   * path; the caller removes it with `drop`. Throws `BlobMismatch` as soon as
   * the stream is longer than `maxSize`.
   */
  async scratch(source: Readable, maxSize: number): Promise<string> {
    const temporary = this.temporary();
    const room = this.roomWatch();
    let received = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > maxSize) {
          done(new BlobMismatch(`the file is longer than ${maxSize} bytes`));
          return;
        }
        if (!room(chunk.length)) {
          done(new NoRoom('the disk is short of the room kept free'));
          return;
        }
        done(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, createWriteStream(temporary, { flags: 'wx' }));
      return temporary;
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async drop(file: string): Promise<void> {
    await rm(file, { force: true });
  }

  /** Deletes the file stored under `hash`, if there is one. */
  async remove(hash: string): Promise<void> {
    await rm(this.pathOf(hash), { force: true });
  }

  private temporary(): string {
    return path.join(this.dir, 'tmp', `${process.pid}-${Date.now()}-${this.counter++}`);
  }

  async has(hash: string): Promise<boolean> {
    return stat(this.pathOf(hash)).then(
      (found) => found.isFile(),
      () => false,
    );
  }

  read(hash: string): ReadStream {
    return createReadStream(this.pathOf(hash));
  }
}
