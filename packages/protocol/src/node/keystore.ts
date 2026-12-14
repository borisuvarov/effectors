// A private key kept encrypted with a password, in the Ethereum keystore
// format (version 3): scrypt for the password, AES-128-CTR for the key, and a
// Keccak-256 check that tells a wrong password from a damaged file. geth,
// Foundry's `cast wallet` and most wallets read the same file.
//
// The upgrade key of a market on a public network is kept this way: a copy of
// the file is useless without the password.

import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { bytesToHex, hexToBytes, keccak256 } from 'viem';
import { accountOf, isPrivateKey, type PrivateKey } from './keys.js';

const scrypt = promisify(scryptCallback) as (password: Buffer, salt: Buffer, length: number, options: object) => Promise<Buffer>;

/** The scrypt cost geth calls standard: about a second and 256 MiB to try one password. */
export const KEYSTORE_SCRYPT_N = 262_144;

export type Keystore = {
  version: 3;
  id: string;
  /** The key's address, lowercase, without 0x. Some programs (Foundry) leave it out. */
  address?: string;
  crypto: {
    cipher: 'aes-128-ctr';
    cipherparams: { iv: string };
    ciphertext: string;
    kdf: 'scrypt';
    kdfparams: { dklen: 32; n: number; r: number; p: number; salt: string };
    mac: string;
  };
};

/** A password that does not open the keystore. */
export class WrongPassword extends Error {}

const HEX = (length: number) => new RegExp(`^[0-9a-f]{${length}}$`);

const derive = (password: string, params: Keystore['crypto']['kdfparams']) =>
  scrypt(Buffer.from(password, 'utf8'), Buffer.from(params.salt, 'hex'), params.dklen, {
    N: params.n,
    r: params.r,
    p: params.p,
    maxmem: 256 * params.n * params.r + 1024 * 1024,
  });

const macOf = (derived: Buffer, ciphertext: Buffer) => hexToBytes(keccak256(Buffer.concat([derived.subarray(16, 32), ciphertext])));

/** Encrypts a key with a password. `n` is lowered only in tests. */
export async function encryptKey(key: PrivateKey, password: string, n = KEYSTORE_SCRYPT_N): Promise<Keystore> {
  const kdfparams = { dklen: 32 as const, n, r: 8, p: 1, salt: randomBytes(32).toString('hex') };
  const derived = await derive(password, kdfparams);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-128-ctr', derived.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(hexToBytes(key)), cipher.final()]);
  return {
    version: 3,
    id: randomUUID(),
    address: accountOf(key).address.slice(2).toLowerCase(),
    crypto: {
      cipher: 'aes-128-ctr',
      cipherparams: { iv: iv.toString('hex') },
      ciphertext: ciphertext.toString('hex'),
      kdf: 'scrypt',
      kdfparams,
      mac: bytesToHex(macOf(derived, ciphertext)).slice(2),
    },
  };
}

/** The keystore in `value`, or an error saying what is wrong with it. */
export function asKeystore(value: unknown, where: string): Keystore {
  const ks = value as Keystore | null;
  const c = ks?.crypto;
  const k = c?.kdfparams;
  const ok =
    ks !== null &&
    typeof ks === 'object' &&
    ks.version === 3 &&
    (ks.address === undefined || (typeof ks.address === 'string' && HEX(40).test(ks.address.toLowerCase()))) &&
    c?.cipher === 'aes-128-ctr' &&
    typeof c.cipherparams?.iv === 'string' &&
    HEX(32).test(c.cipherparams.iv) &&
    typeof c.ciphertext === 'string' &&
    HEX(64).test(c.ciphertext) &&
    c.kdf === 'scrypt' &&
    k?.dklen === 32 &&
    Number.isInteger(k.n) &&
    k.n >= 2 &&
    (k.n & (k.n - 1)) === 0 &&
    k.n <= 2 ** 22 &&
    Number.isInteger(k.r) &&
    k.r >= 1 &&
    k.r <= 16 &&
    Number.isInteger(k.p) &&
    k.p >= 1 &&
    k.p <= 16 &&
    typeof k.salt === 'string' &&
    /^[0-9a-f]{2,128}$/.test(k.salt) &&
    typeof c.mac === 'string' &&
    HEX(64).test(c.mac);
  if (!ok) throw new Error(`${where} is not an Ethereum keystore (version 3, scrypt, aes-128-ctr). It was left as it is`);
  return ks;
}

/** The key a keystore holds. Throws `WrongPassword` when the password does not open it. */
export async function decryptKey(keystore: Keystore, password: string): Promise<PrivateKey> {
  const { crypto: c } = keystore;
  const derived = await derive(password, c.kdfparams);
  const ciphertext = Buffer.from(c.ciphertext, 'hex');
  if (!timingSafeEqual(macOf(derived, ciphertext), Buffer.from(c.mac, 'hex'))) throw new WrongPassword('The password does not open the keystore');
  const decipher = createDecipheriv('aes-128-ctr', derived.subarray(0, 16), Buffer.from(c.cipherparams.iv, 'hex'));
  const key = `0x${Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('hex')}`;
  if (!isPrivateKey(key) || (keystore.address !== undefined && accountOf(key).address.slice(2).toLowerCase() !== keystore.address.toLowerCase())) {
    throw new Error('The keystore opened, but the key in it does not belong to the address it names');
  }
  return key;
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** The keystore in a file, or null when there is no file. */
export function readKeystore(file: string): Keystore | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  let value: unknown = null;
  try {
    value = JSON.parse(text);
  } catch {
    // Reported by asKeystore.
  }
  return asKeystore(value, file);
}

/** Writes a keystore to a new file, readable by its owner only. Never replaces a file. */
export function writeKeystore(file: string, keystore: Keystore): void {
  writeFileSync(file, `${JSON.stringify(keystore, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
}

/** The address of the key in a keystore, in the platform's form; null when the file does not say. */
export const keystoreAddress = (keystore: Keystore): string | null =>
  keystore.address === undefined ? null : `0x${keystore.address.toLowerCase()}`;
