// The registry contract as programs use it: the ids it derives, and its state
// as plain records.

import { encodeAbiParameters, keccak256 } from 'viem';
import { bytes32, hashOf, type Hex } from './bytes.js';

export { registryAbi } from './evm/artifacts.js';

/** What the contract's `VERSION` must say for this build to work with it. */
export const REGISTRY_VERSION = 'effectors-registry/1';

export const flagIdOf = (taskId: string, server: string): string =>
  hashOf(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }], [bytes32(taskId), server as Hex])));

export type ServerRecord = {
  /** The address of the server's wallet: the key it is known by. */
  key: string;
  /** As announced. Anyone can announce anything: validate before use. */
  url: string;
};

export type FlagRecord = {
  id: string;
  taskId: string;
  server: string;
  reason: number;
  noteHash: string | null;
};

export type RegistryState = {
  /** Address of the escrow contract this registry belongs to. */
  escrow: string;
  servers: ServerRecord[];
  /** Flags of registered servers only. */
  flags: FlagRecord[];
};

/** A URL longer than this is not a server address. The contract refuses longer ones too. */
export const MAX_SERVER_URL_LENGTH = 200;

/**
 * The announced URL as a base for requests, or null when it cannot be one.
 * This checks the form only. Before connecting, a server also has to check
 * where the host name leads.
 */
export function serverBaseUrl(announced: string): URL | null {
  if (announced.length > MAX_SERVER_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(announced);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}
