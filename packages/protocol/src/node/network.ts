// Which chain a program works on, and where it reaches it.

export type NetworkConfig = {
  /** `local`, `base-sepolia` or `base`. */
  name: string;
  chainId: number;
  /** JSON-RPC endpoint. */
  rpc: string;
  /**
   * The USDC contract a new market is deployed for. Null on the local
   * network, where a test USDC is deployed together with the market.
   */
  usdc: string | null;
  /**
   * Blocks a reader stays behind the head of the chain, so that what it has
   * read is not taken back by a reorganisation.
   */
  confirmations: number;
  /** The most blocks one request for logs may span. Public endpoints refuse wide ranges. */
  logChunk: number;
  /** Where a person looks at a transaction or an address. Null on the local network. */
  explorer: string | null;
};

/** The chain `anvil` runs: `npm run network:up`. */
export const LOCAL_NETWORK: NetworkConfig = {
  name: 'local',
  chainId: 31337,
  rpc: 'http://127.0.0.1:8545',
  usdc: null,
  confirmations: 0,
  logChunk: 50_000,
  explorer: null,
};

/** Base's test network. USDC from Circle's faucet, ETH from the faucets Base lists. */
export const BASE_SEPOLIA: NetworkConfig = {
  name: 'base-sepolia',
  chainId: 84532,
  rpc: 'https://sepolia.base.org',
  usdc: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
  confirmations: 2,
  logChunk: 2_000,
  explorer: 'https://sepolia.basescan.org',
};

export const BASE: NetworkConfig = {
  name: 'base',
  chainId: 8453,
  rpc: 'https://mainnet.base.org',
  usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  confirmations: 2,
  logChunk: 2_000,
  explorer: 'https://basescan.org',
};

export const NETWORKS: readonly NetworkConfig[] = [LOCAL_NETWORK, BASE_SEPOLIA, BASE];

/**
 * The first of the accounts `anvil` funds with ETH. Its key is public, so it
 * is good for the local network and nothing else.
 */
export const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

/** A setting that is missing or wrong. The message says which, for the person who runs the program. */
export class ConfigError extends Error {}

export type Env = Record<string, string | undefined>;

/**
 * The network from environment variables:
 *
 *   EFFECTORS_NETWORK   local (default), base-sepolia, base
 *   EFFECTORS_RPC_URL   a JSON-RPC endpoint instead of the network's public one
 */
export function networkFromEnv(env: Env): NetworkConfig {
  const name = env['EFFECTORS_NETWORK'] || LOCAL_NETWORK.name;
  const network = NETWORKS.find((known) => known.name === name);
  if (network === undefined) {
    throw new ConfigError(`EFFECTORS_NETWORK must be one of: ${NETWORKS.map((known) => known.name).join(', ')}`);
  }
  const rpc = env['EFFECTORS_RPC_URL'];
  if (rpc !== undefined && rpc !== '' && !/^(https?|wss?):\/\//.test(rpc)) {
    throw new ConfigError('EFFECTORS_RPC_URL must be an http(s) or ws(s) URL');
  }
  return rpc ? { ...network, rpc } : network;
}
