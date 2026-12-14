// Bytes, hex and hashing. Everything on the platform is addressed by the
// SHA-256 of its exact bytes, written as 64 lowercase hex characters. Ids the
// contracts make are written the same way. Keys are addresses on chain:
// 0x and 40 lowercase hex characters.

import { isAddress as isAddressStrict } from 'viem';

const HEX = /^[0-9a-f]*$/;
const HASH = /^[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;

/** Hex as the chain and viem write it. */
export type Hex = `0x${string}`;

export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Parses lowercase hex. Throws on anything else: a silent zero byte would be a different hash. */
export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !HEX.test(hex)) throw new Error('Not a lowercase hex string');
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return bytes;
}

/** True for the hex form of a 32-byte value: a hash, a key or an id. */
export const isHash = (value: unknown): value is string => typeof value === 'string' && HASH.test(value);

/** True for the address of a key or a contract, in lowercase. */
export const isAddress = (value: unknown): value is string => typeof value === 'string' && ADDRESS.test(value);

/** An address in the form this platform writes it, or null for anything that is not one. */
export const normalAddress = (value: string): string | null => {
  const lower = value.trim().toLowerCase();
  return isAddress(lower) ? lower : null;
};

/**
 * An address a person typed, or why it is not one. Mixed capitals are the
 * EIP-55 checksum, and a typo almost always breaks it: then the text is
 * refused rather than read as some other address nobody holds.
 */
export function readAddress(text: string): { address: string } | { problem: 'not-an-address' | 'checksum' } {
  const trimmed = text.trim();
  if (!/^0x[0-9a-fA-F]{40}$/i.test(trimmed)) return { problem: 'not-an-address' };
  const hex = trimmed.slice(2);
  // All in one case, an address carries no checksum (EIP-55).
  const oneCase = hex === hex.toLowerCase() || hex === hex.toUpperCase();
  if (!oneCase && !isAddressStrict(`0x${hex}`, { strict: true })) return { problem: 'checksum' };
  return { address: `0x${hex.toLowerCase()}` };
}

const ZERO_HASH = '0'.repeat(64);

/** A hash or id as the 32-byte value the contracts take. */
export const bytes32 = (hash: string): Hex => `0x${hash}`;

/** A 32-byte value from the chain as 64 lowercase hex characters. */
export const hashOf = (value: Hex): string => value.slice(2).toLowerCase();

/** The contracts store "no hash" as 32 zero bytes. */
export const hashOrNull = (value: Hex): string | null => {
  const hex = hashOf(value);
  return hex === ZERO_HASH ? null : hex;
};

export const NO_HASH: Hex = `0x${ZERO_HASH}`;

export const equalBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

export const randomBytes32 = (): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(32));

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  // The copy gives WebCrypto a plain ArrayBuffer whatever the input is backed by.
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
}

export const sha256Hex = async (bytes: Uint8Array): Promise<string> => toHex(await sha256(bytes));
