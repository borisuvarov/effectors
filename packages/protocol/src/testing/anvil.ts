// A throwaway chain for tests: `anvil` from Foundry, started on a free port,
// with a fresh market deployed on it. For tests only.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTestClient, http, publicActions, type Hex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { MarketInfo } from '../actions.js';
import { testUsdcAbi } from '../evm/artifacts.js';
import { chainOf, publicClientOf, walletClientOf, accountOf, type PrivateKey } from '../node/keys.js';
import { deployMarket, marketInfo } from '../node/market.js';
import { ANVIL_KEY, LOCAL_NETWORK, type NetworkConfig } from '../node/network.js';

/** Keys `anvil` funds with ETH at start. Public: for tests and the local network only. */
export const ANVIL_KEYS: readonly PrivateKey[] = [
  ANVIL_KEY,
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
];

export type Anvil = {
  network: NetworkConfig;
  client: PublicClient;
  /** Sets the time of the next block and mines it. */
  setTime(seconds: number): Promise<void>;
  /** The time of the latest block. */
  time(): Promise<number>;
  snapshot(): Promise<Hex>;
  revert(id: Hex): Promise<void>;
  /** Gives an address ETH, in wei. */
  fund(address: string, wei: bigint): Promise<void>;
  stop(): Promise<void>;
};

const running = new Set<ChildProcess>();
process.on('exit', () => {
  for (const child of running) child.kill();
});

/** Starts `anvil` with its first block at `timestamp`, and waits until it answers. */
export async function startAnvil(timestamp?: number): Promise<Anvil> {
  const args = ['--port', '0', '--host', '127.0.0.1'];
  if (timestamp !== undefined) args.push('--timestamp', String(timestamp));
  const child = spawn('anvil', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  running.add(child);
  const port = await new Promise<number>((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error(`anvil did not start:\n${seen}`)), 20_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`anvil could not be started (is Foundry installed?): ${error.message}`));
    });
    child.stdout!.on('data', (chunk: Buffer) => {
      seen += chunk.toString();
      const match = /Listening on [\d.]+:(\d+)/.exec(seen);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  child.stdout!.resume();
  child.stderr!.resume();

  const network: NetworkConfig = { ...LOCAL_NETWORK, rpc: `http://127.0.0.1:${port}` };
  const test = createTestClient({ chain: chainOf(network), mode: 'anvil', transport: http(network.rpc) }).extend(publicActions);
  return {
    network,
    client: publicClientOf(network),
    async setTime(seconds) {
      await test.setNextBlockTimestamp({ timestamp: BigInt(seconds) });
      await test.mine({ blocks: 1 });
    },
    async time() {
      return Number((await test.getBlock()).timestamp);
    },
    snapshot: () => test.snapshot(),
    revert: (id) => test.revert({ id }),
    fund: (address, wei) => test.setBalance({ address: address as Hex, value: wei }),
    async stop() {
      running.delete(child);
      if (child.exitCode !== null) return;
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill();
      });
    },
  };
}

export type TestMarket = {
  market: MarketInfo;
  /** Key of the wallet that deployed the market and holds ETH: a server's wallet in tests. */
  deployerKey: PrivateKey;
  upgradeKeyFile: string;
  /** Gives an address test USDC, in units. */
  mintUsdc(address: string, units: bigint): Promise<void>;
  usdcBalance(address: string): Promise<bigint>;
  cleanup(): void;
};

/** Deploys a market with a test USDC on the chain, paid for by the first anvil key. */
export async function deployTestMarket(anvil: Anvil, deployerKey: PrivateKey = ANVIL_KEYS[0]!): Promise<TestMarket> {
  const dir = mkdtempSync(path.join(tmpdir(), 'effectors-market-'));
  const deployed = await deployMarket({ network: anvil.network, walletKey: deployerKey, dir, log: () => {} });
  const market = await marketInfo(anvil.client, deployed.record.registry);
  const minter = walletClientOf(anvil.network, accountOf(deployerKey));
  const token = market.token.address as Hex;
  return {
    market,
    deployerKey,
    upgradeKeyFile: deployed.upgradeKeyFile,
    async mintUsdc(address, units) {
      const hash = await minter.writeContract({
        address: token,
        abi: testUsdcAbi,
        functionName: 'mint',
        args: [address as Hex, units],
        account: minter.account!,
        chain: minter.chain,
      });
      await anvil.client.waitForTransactionReceipt({ hash });
    },
    usdcBalance: (address) => anvil.client.readContract({ address: token, abi: testUsdcAbi, functionName: 'balanceOf', args: [address as Hex] }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A fresh key that holds nothing, with its address in the platform's form. */
export function newKey(): { key: PrivateKey; address: string; account: ReturnType<typeof privateKeyToAccount> } {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  return { key, address: account.address.toLowerCase(), account };
}
