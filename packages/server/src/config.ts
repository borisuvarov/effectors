// How a server is set up. Everything comes from environment variables, so the
// same build runs on a laptop, in Docker and on a host.

import path from 'node:path';
import { isAddress, normalAddress, serverBaseUrl } from '@effectors/protocol';
import {
  ANVIL_KEY,
  ConfigError,
  LOCAL_NETWORK,
  MAX_RELAY_WALLETS,
  isPrivateKey,
  networkFromEnv,
  type Env,
  type NetworkConfig,
  type PrivateKey,
} from '@effectors/protocol/node';
import type { RateLimit } from './limits.js';
import type { ListingPolicy } from './moderation.js';

export type ServerConfig = {
  host: string;
  port: number;
  /** Where the database, the stored files and the copy of the market live. */
  dataDir: string;
  network: NetworkConfig;
  /** Key of the wallet that pays fees. Its address is the server's key in the registry. */
  walletKey: PrivateKey;
  /** How many wallets send users' calls at once: the server wallet and relay wallets made from its key. */
  relayWallets: number;
  /** Address of the registry contract of the market to join. Null on the local network deploys one. */
  registryAddress: string | null;
  /** The URL other servers and users reach this server at. Null keeps it out of the registry. */
  publicUrl: string | null;
  policy: ListingPolicy;
  /** Keys of other servers whose flags take a task down here. */
  trustedServers: string[];
  /** Bearer token for the operator's endpoints. Null turns them off. */
  operatorToken: string | null;
  /** Hand out test USDC. Local network only. */
  faucet: boolean;
  /** Fetch from servers on private addresses. For development only. */
  allowPrivatePeers: boolean;
  /** Take the client address from X-Forwarded-For. Only behind a proxy that sets it. */
  trustProxy: boolean;
  /** Folder with the built site, served next to the API. Null serves the API only. */
  siteDir: string | null;
  /**
   * Seconds between scheduled looks at the chain. The server also looks right
   * after each call it sends, and when asked for a task or a file it does not
   * know yet, so this paces only what reaches the chain some other way.
   */
  pollSeconds: number;
  /** Seconds to wait past a deadline before trusting that the chain has passed it too. */
  clockMargin: number;
  limits: {
    /** Calls sent per client. */
    relay: RateLimit;
    /** Uploads per client. */
    upload: RateLimit;
    /** Calls that may wait for the wallet before the server says it is busy. */
    maxWaiting: number;
    /** Calls of others the server sends, and pays for, in an hour, from all clients together. */
    relayCallsPerHour: number;
    /** The shortest time between two looks at the chain, in milliseconds, whoever asks for one. */
    chainReadSpacingMs: number;
    /**
     * A request for a task or a file the server does not know makes it look at
     * the chain only when its copy is older than this, in seconds: anyone can
     * make such a request, and every look costs requests to the endpoint.
     */
    lookOnRequestSeconds: number;
    /** The largest call the server sends, in bytes. */
    maxCallBytes: number;
    /** The largest file the server stores, in bytes. */
    maxFileBytes: number;
    /** The server stores no file of a document that lists more than this in total, in bytes. */
    maxDocumentFilesBytes: number;
    /** Bytes left free on the data disk for the copy of the chain: below them the server takes in no document or file. */
    minFreeBytes: number;
    /** How long another server asked for a hash may stay silent, in milliseconds. */
    peerIdleMs: number;
    /** How long the other servers together may take over one hash in one round, in milliseconds. */
    peerHashMs: number;
  };
};

const MIB = 1024 * 1024;

export { ConfigError };

function integer(env: Env, name: string, fallback: number, min = 0): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new ConfigError(`${name} must be a whole number of at least ${min}`);
  return value;
}

function flag(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new ConfigError(`${name} must be 1 or 0`);
}

const text = (env: Env, name: string): string | null => {
  const raw = env[name];
  return raw === undefined || raw === '' ? null : raw;
};

/** Reads the configuration from environment variables. See docs/server.md for what each one does. */
export function configFromEnv(env: Env = process.env): ServerConfig {
  const network = networkFromEnv(env);
  const local = network.name === LOCAL_NETWORK.name;

  const walletKey = text(env, 'EFFECTORS_WALLET_KEY')?.toLowerCase() ?? (local ? ANVIL_KEY : null);
  if (walletKey === null) throw new ConfigError(`EFFECTORS_WALLET_KEY is required on the ${network.name} network`);
  if (!isPrivateKey(walletKey)) throw new ConfigError('EFFECTORS_WALLET_KEY must be a private key: 0x and 64 hex characters');

  const relayWallets = integer(env, 'EFFECTORS_RELAY_WALLETS', 1, 1);
  if (relayWallets > MAX_RELAY_WALLETS) throw new ConfigError(`EFFECTORS_RELAY_WALLETS must be at most ${MAX_RELAY_WALLETS}`);

  const registryText = text(env, 'EFFECTORS_REGISTRY');
  const registryAddress = registryText === null ? null : normalAddress(registryText);
  if (registryText !== null && registryAddress === null) {
    throw new ConfigError('EFFECTORS_REGISTRY must be a contract address: 0x and 40 hex characters');
  }
  if (registryAddress === null && !local) throw new ConfigError(`EFFECTORS_REGISTRY is required on the ${network.name} network`);

  const publicUrl = text(env, 'EFFECTORS_PUBLIC_URL');
  if (publicUrl !== null && serverBaseUrl(publicUrl) === null) {
    throw new ConfigError('EFFECTORS_PUBLIC_URL must be an http(s) URL without a query, at most 200 characters');
  }

  const policy = text(env, 'EFFECTORS_LISTING') ?? 'screen';
  if (policy !== 'review' && policy !== 'screen' && policy !== 'open') {
    throw new ConfigError('EFFECTORS_LISTING must be review, screen or open');
  }

  const trustedServers = (text(env, 'EFFECTORS_TRUSTED_SERVERS') ?? '')
    .split(',')
    .map((key) => key.trim().toLowerCase())
    .filter(Boolean);
  if (!trustedServers.every(isAddress)) {
    throw new ConfigError('EFFECTORS_TRUSTED_SERVERS must be server keys (addresses) separated by commas');
  }

  const operatorToken = text(env, 'EFFECTORS_OPERATOR_TOKEN');
  if (operatorToken !== null && operatorToken.length < 24) {
    throw new ConfigError('EFFECTORS_OPERATOR_TOKEN must be at least 24 characters');
  }

  const faucet = flag(env, 'EFFECTORS_FAUCET', local);
  if (faucet && !local) throw new ConfigError('EFFECTORS_FAUCET works on the local network only');

  return {
    host: text(env, 'EFFECTORS_HOST') ?? '127.0.0.1',
    port: integer(env, 'EFFECTORS_PORT', 3001),
    dataDir: path.resolve(text(env, 'EFFECTORS_DATA_DIR') ?? path.join('.effectors', 'server')),
    network,
    walletKey,
    relayWallets,
    registryAddress,
    publicUrl,
    policy,
    trustedServers,
    operatorToken,
    faucet,
    allowPrivatePeers: flag(env, 'EFFECTORS_ALLOW_PRIVATE_PEERS', local),
    trustProxy: flag(env, 'EFFECTORS_TRUST_PROXY', false),
    siteDir: text(env, 'EFFECTORS_SITE_DIR'),
    // A public endpoint counts every request against a quota, and logs are
    // given out a limited span of blocks at a time, so a public network is
    // looked at every three minutes; the local one, which costs nothing, often.
    pollSeconds: integer(env, 'EFFECTORS_POLL_SECONDS', local ? 5 : 180, 1),
    clockMargin: integer(env, 'EFFECTORS_CLOCK_MARGIN', 30),
    limits: {
      relay: {
        burst: integer(env, 'EFFECTORS_RELAY_BURST', 6, 1),
        perMinute: integer(env, 'EFFECTORS_RELAY_PER_MINUTE', 2, 1),
      },
      upload: {
        burst: integer(env, 'EFFECTORS_UPLOAD_BURST', 60, 1),
        perMinute: integer(env, 'EFFECTORS_UPLOAD_PER_MINUTE', 30, 1),
      },
      maxWaiting: integer(env, 'EFFECTORS_RELAY_QUEUE', 20, 1),
      relayCallsPerHour: integer(env, 'EFFECTORS_RELAY_CALLS_PER_HOUR', 600, 1),
      chainReadSpacingMs: integer(env, 'EFFECTORS_CHAIN_READ_SPACING_MS', 1000),
      lookOnRequestSeconds: integer(env, 'EFFECTORS_LOOK_ON_REQUEST_SECONDS', local ? 0 : 30),
      // A call to the escrow contract is under 1 KiB.
      maxCallBytes: integer(env, 'EFFECTORS_MAX_CALL_BYTES', 4 * 1024, 1024),
      maxFileBytes: integer(env, 'EFFECTORS_MAX_FILE_MIB', 64, 1) * MIB,
      maxDocumentFilesBytes: integer(env, 'EFFECTORS_MAX_RESULT_MIB', 256, 1) * MIB,
      minFreeBytes: integer(env, 'EFFECTORS_MIN_FREE_MIB', 1024, 0) * MIB,
      peerIdleMs: 15_000,
      // Time enough for the largest file from a slow server.
      peerHashMs: 120_000,
    },
  };
}
