// Private keys on disk, and the viem clients made from them.
//
// A key file holds one private key: 0x and 64 hex characters, and a newline.
// It is written with permissions for its owner only, and never replaced: a
// file that is there and is not a key stops the program, because a new key
// written over it would lose whatever the old one holds.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  encodePacked,
  fallback,
  http,
  keccak256,
  webSocket,
  type Chain,
  type PrivateKeyAccount,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia, foundry } from 'viem/chains';
import type { NetworkConfig } from './network.js';

const KEY = /^0x[0-9a-f]{64}$/;

export type PrivateKey = `0x${string}`;

/** True for a private key written the way this platform writes them. */
export const isPrivateKey = (value: unknown): value is PrivateKey => typeof value === 'string' && KEY.test(value);

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** The key a file holds, or null when there is no file. */
export function readKeyFile(file: string): PrivateKey | null {
  let saved: string;
  try {
    saved = readFileSync(file, 'utf8').trim().toLowerCase();
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  if (!isPrivateKey(saved)) {
    throw new Error(`${file} does not hold a private key (0x and 64 hex characters). It was left as it is`);
  }
  return saved;
}

/** The most wallets one server sends its users' calls from. */
export const MAX_RELAY_WALLETS = 16;

/** Order of the secp256k1 group: a private key is a number from 1 to this, less one. */
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * The key of a server's relay wallet number `index` (2 and up), made from the
 * server wallet's key: one secret, kept where the server key is, holds every
 * wallet the server sends from. Wallet 1 is the server wallet itself.
 */
export function relayWalletKey(serverKey: PrivateKey, index: number): PrivateKey {
  if (!Number.isInteger(index) || index < 2 || index > MAX_RELAY_WALLETS) throw new RangeError(`No relay wallet ${index}`);
  for (let attempt = 0; ; attempt++) {
    const key = keccak256(encodePacked(['bytes32', 'string', 'uint8', 'uint8'], [serverKey, 'effectors relay wallet', index, attempt]));
    const value = BigInt(key);
    // Every hash but one in about 2^128 is a key.
    if (value > 0n && value < CURVE_ORDER) return key;
  }
}

/** The key from a file, made and saved on first use. */
export function keyFromFile(file: string): PrivateKey {
  const saved = readKeyFile(file);
  if (saved !== null) return saved;
  const key = generatePrivateKey();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
  return key;
}

/**
 * An account for a key. It asks the chain for its nonce before each
 * transaction, so a program sends one at a time and waits for it.
 */
export const accountOf = (key: PrivateKey): PrivateKeyAccount => privateKeyToAccount(key);

const CHAINS: Record<number, Chain> = { [foundry.id]: foundry, [baseSepolia.id]: baseSepolia, [base.id]: base };

/** viem's description of the network's chain, with the endpoint this program uses. */
export function chainOf(network: NetworkConfig): Chain {
  const known = CHAINS[network.chainId];
  const rpcUrls = { default: { http: [network.rpc] } };
  return known
    ? { ...known, rpcUrls }
    : { id: network.chainId, name: network.name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls };
}

const transportOf = (network: NetworkConfig): Transport => {
  // Repeats after 0.5, 1, 2, 4, 8 and 16 seconds: half a minute of patience with a busy endpoint.
  const retries = { retryCount: 6, retryDelay: 500 };
  if (network.rpc.startsWith('ws')) return webSocket(network.rpc, { ...retries, timeout: 30_000 });
  // The outer transport repeats a failed request, so a caller can ask once
  // without repeats: `request(..., { retryCount: 0 })` reaches only this level.
  return fallback([http(network.rpc, { retryCount: 0, timeout: 30_000 })], retries);
};

export const publicClientOf = (network: NetworkConfig): PublicClient =>
  createPublicClient({ chain: chainOf(network), transport: transportOf(network), pollingInterval: 1_000 }) as PublicClient;

export const walletClientOf = (network: NetworkConfig, account: PrivateKeyAccount): WalletClient =>
  createWalletClient({ chain: chainOf(network), transport: transportOf(network), account, pollingInterval: 1_000 });
