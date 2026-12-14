// A market on chain: deploying its two contracts, checking what is deployed
// against the contracts this program was built with, and replacing their code.
//
// A market is deployed once, by whoever starts it. Every server after that
// needs only the registry's address. Both contracts sit behind ERC-1967
// proxies owned by the upgrade key: the one key the chain accepts new code
// from. The deployer makes it and keeps it in a file, apart from the wallet
// that pays for the deployment.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  encodeFunctionData,
  formatEther,
  type Abi,
  type PublicClient,
} from 'viem';
import type { MarketInfo, TokenInfo } from '../actions.js';
import { isAddress, type Hex } from '../bytes.js';
import { ESCROW_VERSION, escrowAbi } from '../escrow.js';
import {
  escrowBytecode,
  escrowDeployedBytecode,
  escrowImmutables,
  proxyAbi,
  proxyBytecode,
  registryBytecode,
  registryDeployedBytecode,
  registryImmutables,
  testUsdcAbi,
  testUsdcBytecode,
} from '../evm/artifacts.js';
import { REGISTRY_VERSION, registryAbi } from '../registry.js';
import { accountOf, keyFromFile, publicClientOf, walletClientOf, type PrivateKey } from './keys.js';
import type { Sender } from './send.js';
import type { NetworkConfig } from './network.js';

export type ContractName = 'escrow' | 'registry';

const lower = (address: string) => address.toLowerCase();

const tokenAbi = [
  { type: 'function', name: 'name', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'version', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [{ type: 'address' }, { type: 'uint256' }],
    outputs: [{ type: 'bool' }],
  },
] as const;

export { tokenAbi };

/** What a signer needs to know about the token: its EIP-712 domain above all. */
export async function tokenInfo(client: PublicClient, address: string): Promise<TokenInfo> {
  const token = { address: address as Hex, abi: tokenAbi } as const;
  const [name, version, symbol, decimals] = await Promise.all([
    client.readContract({ ...token, functionName: 'name' }),
    client.readContract({ ...token, functionName: 'version' }),
    client.readContract({ ...token, functionName: 'symbol' }),
    client.readContract({ ...token, functionName: 'decimals' }),
  ]);
  return { address: lower(address), name, version, symbol, decimals };
}

/** The market whose registry is at `registry`, as a signer needs to know it. */
export async function marketInfo(client: PublicClient, registry: string): Promise<MarketInfo> {
  const escrow = await client.readContract({ address: registry as Hex, abi: registryAbi, functionName: 'escrow' });
  const token = await client.readContract({ address: escrow, abi: escrowAbi, functionName: 'token' });
  return {
    chainId: await client.getChainId(),
    escrow: lower(escrow),
    registry: lower(registry),
    token: await tokenInfo(client, token),
  };
}

// --- deploying

/** What a deployment leaves on disk, so that one cut short can be taken up again. */
export type MarketRecord = {
  network: string;
  chainId: number;
  /** The token rewards are paid in. */
  token: string;
  /** The address of the upgrade key: the owner of both contracts. */
  owner: string;
  /** Null until the escrow proxy is on chain. */
  escrow: string | null;
  /** The block the escrow proxy was deployed in: where readers start. */
  startBlock: number | null;
  registry: string | null;
};

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

export function readMarketRecord(file: string): MarketRecord | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  let saved: Partial<MarketRecord> | null = null;
  try {
    saved = JSON.parse(text) as Partial<MarketRecord>;
  } catch {
    // Reported below.
  }
  const ok =
    saved !== null &&
    typeof saved.network === 'string' &&
    typeof saved.chainId === 'number' &&
    isAddress(saved.token) &&
    isAddress(saved.owner) &&
    (saved.escrow === null || isAddress(saved.escrow)) &&
    (saved.registry === null || isAddress(saved.registry));
  if (!ok) throw new Error(`${file} is not a record of a deployed market. It was left as it is`);
  return saved as MarketRecord;
}

function writeMarketRecord(file: string, record: MarketRecord): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(temporary, file);
}

export const senderOf = (network: NetworkConfig, key: PrivateKey): Sender => {
  const account = accountOf(key);
  return { account, wallet: walletClientOf(network, account), client: publicClientOf(network) };
};

async function deploy(sender: Sender, abi: Abi, bytecode: Hex, args: readonly unknown[]): Promise<{ address: string; block: number }> {
  const hash = await sender.wallet.deployContract({ abi, bytecode, args, account: sender.account, chain: sender.wallet.chain } as never);
  const receipt = await sender.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`The deployment in ${hash} failed`);
  return { address: lower(receipt.contractAddress), block: Number(receipt.blockNumber) };
}

/** Deploys a contract's code and a proxy in front of it, initialised by `init`. */
async function deployBehindProxy(sender: Sender, abi: Abi, bytecode: Hex, init: Hex) {
  const implementation = await deploy(sender, abi, bytecode, []);
  return deploy(sender, proxyAbi as Abi, proxyBytecode, [implementation.address, init]);
}

export type DeployOptions = {
  network: NetworkConfig;
  /** Key of the wallet that pays for the deployments. It needs ETH. */
  walletKey: PrivateKey;
  /** Folder for the upgrade key and the record of the deployment. */
  dir: string;
  /**
   * The upgrade key, made and kept by the caller in `file`. Left out, a key
   * is made and kept unencrypted in `dir`: good for the local network only.
   */
  owner?: { address: string; file: string };
  log: (line: string) => void;
};

export type Deployed = {
  record: MarketRecord & { escrow: string; registry: string; startBlock: number };
  recordFile: string;
  upgradeKeyFile: string;
  /** False when the folder already recorded this market and nothing was deployed. */
  fresh: boolean;
};

/**
 * Deploys the escrow contract and the registry that belongs to it, both owned
 * by the upgrade key kept in `dir`. On the local network a test USDC comes
 * first. The key is on disk before anything is sent, and each address as soon
 * as it exists: a run that is cut short is taken up where it stopped by
 * running it again.
 */
export async function deployMarket(options: DeployOptions): Promise<Deployed> {
  const { network, dir, log } = options;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const upgradeKeyFile = options.owner?.file ?? path.join(dir, 'upgrade-key');
  const recordFile = path.join(dir, `market-${network.name}.json`);
  const owner = lower(options.owner?.address ?? accountOf(keyFromFile(upgradeKeyFile)).address);
  const sender = senderOf(network, options.walletKey);

  let record = readMarketRecord(recordFile);
  if (record !== null && (record.chainId !== network.chainId || record.owner !== owner)) {
    throw new Error(`${recordFile} records a market on another chain or with another upgrade key. It was left as it is`);
  }
  const fresh = record === null || record.registry === null;

  if (record === null) {
    let token = network.usdc;
    if (token === null) {
      log('deploying a test USDC...');
      token = (await deploy(sender, testUsdcAbi as Abi, testUsdcBytecode, [])).address;
    }
    record = { network: network.name, chainId: network.chainId, token, owner, escrow: null, startBlock: null, registry: null };
    writeMarketRecord(recordFile, record);
  }

  if (record.escrow === null) {
    log('deploying the escrow contract...');
    const init = encodeFunctionData({
      abi: escrowAbi,
      functionName: 'initialize',
      args: [owner as Hex, record.token as Hex],
    });
    const escrow = await deployBehindProxy(sender, escrowAbi as Abi, escrowBytecode, init);
    record = { ...record, escrow: escrow.address, startBlock: escrow.block };
    writeMarketRecord(recordFile, record);
  }

  if (record.registry === null) {
    log('deploying the registry...');
    const init = encodeFunctionData({
      abi: registryAbi,
      functionName: 'initialize',
      args: [owner as Hex, record.escrow as Hex, BigInt(record.startBlock!)],
    });
    const registry = await deployBehindProxy(sender, registryAbi as Abi, registryBytecode, init);
    record = { ...record, registry: registry.address };
    writeMarketRecord(recordFile, record);
  }

  return { record: record as Deployed['record'], recordFile, upgradeKeyFile, fresh };
}

// --- checking what is deployed

/** Where an ERC-1967 proxy keeps the address of its code. */
const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

const BUILD = {
  escrow: { abi: escrowAbi as Abi, version: ESCROW_VERSION, code: escrowDeployedBytecode, immutables: escrowImmutables },
  registry: { abi: registryAbi as Abi, version: REGISTRY_VERSION, code: registryDeployedBytecode, immutables: registryImmutables },
} as const;

/**
 * The code this build's contract has once deployed at `address`. The only
 * values its constructor fills in are the contract's own address, which the
 * UUPS code keeps to tell a call to itself from a call through the proxy: a
 * copy of the code with other values there would pass for this build while
 * refusing every later upgrade.
 */
function deployedAt(code: string, immutables: readonly { start: number; length: number }[], address: string): string {
  let hex = code.toLowerCase().replace(/^0x/, '');
  const self = address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  for (const { start, length } of immutables) {
    if (length !== 32) throw new Error('The build has a constructor value this program does not know');
    hex = hex.slice(0, start * 2) + self + hex.slice((start + length) * 2);
  }
  return hex;
}

/** True when the code at `implementation` is, byte for byte, the code of this build's `contract` deployed there. */
export async function isBuildCode(client: PublicClient, contract: ContractName, implementation: string): Promise<boolean> {
  const build = BUILD[contract];
  const code = ((await client.getCode({ address: implementation as Hex })) ?? '0x').toLowerCase().replace(/^0x/, '');
  return code === deployedAt(build.code, build.immutables, implementation);
}

export type ContractReport = {
  address: string;
  /** What the contract says its version is; null when it has no such function. */
  version: string | null;
  /** The address of the code behind the proxy. */
  implementation: string;
  owner: string | null;
  /** True when the code behind the proxy is the code this program was built with. */
  sameBuild: boolean;
};

export async function inspectContract(client: PublicClient, contract: ContractName, address: string): Promise<ContractReport | null> {
  const build = BUILD[contract];
  const slot = await client.getStorageAt({ address: address as Hex, slot: IMPLEMENTATION_SLOT });
  if (slot === undefined || /^0x0*$/.test(slot)) return null;
  const implementation = lower(`0x${slot.slice(-40)}`);
  const read = (functionName: string) =>
    client.readContract({ address: address as Hex, abi: build.abi, functionName } as never).then(
      (value) => String(value),
      () => null,
    );
  const [version, owner, buildCode] = await Promise.all([read('VERSION'), read('owner'), isBuildCode(client, contract, implementation)]);
  return {
    address: lower(address),
    version,
    implementation,
    owner: owner === null ? null : lower(owner),
    sameBuild: version === build.version && buildCode,
  };
}

export type MarketReport = {
  escrow: ContractReport;
  registry: ContractReport;
  token: TokenInfo;
  startBlock: number;
};

/** What the chain holds at the market whose registry is at `registry`. Throws when it is not a market. */
export async function inspectMarket(client: PublicClient, registryAddress: string): Promise<MarketReport> {
  const notRegistry = () => new Error(`There is no effectors registry at ${registryAddress}`);
  const registry = await inspectContract(client, 'registry', registryAddress);
  if (registry === null || registry.version === null) throw notRegistry();
  const [escrowAddress, startBlock] = await Promise.all([
    client.readContract({ address: registryAddress as Hex, abi: registryAbi, functionName: 'escrow' }),
    client.readContract({ address: registryAddress as Hex, abi: registryAbi, functionName: 'startBlock' }),
  ]).catch(() => {
    throw notRegistry();
  });
  const escrow = await inspectContract(client, 'escrow', escrowAddress);
  if (escrow === null || escrow.version === null) throw new Error(`The registry points at ${lower(escrowAddress)}, and there is no escrow contract there`);
  const token = await client.readContract({ address: escrowAddress, abi: escrowAbi, functionName: 'token' });
  return { escrow, registry, token: await tokenInfo(client, token), startBlock: Number(startBlock) };
}

/** Throws unless both contracts run the code this program was built with. */
export function assertSameBuild(report: MarketReport): void {
  const different = (['escrow', 'registry'] as const).filter((name) => !report[name].sameBuild);
  if (different.length > 0) {
    throw new Error(
      `The ${different.join(' and ')} contract${different.length > 1 ? 's' : ''} of this market ${different.length > 1 ? 'run' : 'runs'} ` +
        'code other than this build was made for. Use the release the market runs, or ask the holder of its upgrade key to upgrade it',
    );
  }
}

// --- upgrading

export type UpgradeOptions = {
  network: NetworkConfig;
  /** Key of the wallet that pays for the new code. It needs ETH. */
  walletKey: PrivateKey;
  /** The upgrade key: the key the market was deployed with. */
  upgradeKey: PrivateKey;
  registry: string;
  /**
   * Code of this build deployed by an earlier run that stopped before the
   * switch, by contract. It is used again if it is this build's code, so a
   * run taken up again does not pay for the code twice.
   */
  deployed?: Partial<Record<ContractName, string>>;
  /** Told the address of new code as soon as it is on chain, before the switch. */
  onDeployed?: (name: ContractName, address: string) => void;
  log: (line: string) => void;
};

/** The contracts whose code was replaced. */
export type Upgraded = ContractName[];

type ContractCall = { address: Hex; abi: Abi; functionName: string; args: readonly unknown[] };

/**
 * Sends a call from the upgrade key. The wallet sends the key the ETH for
 * the fee first if it holds too little: the key holds nothing between uses.
 */
/**
 * More gas than any call of the upgrade key takes (a switch to new code takes
 * about 40,000). The key is funded for this much before its call is
 * estimated: a public node estimates a call only up to what its sender could
 * pay for, and refuses one from an empty account.
 */
const OWNER_CALL_GAS = 300_000n;

async function callAsOwner(payer: Sender, owner: Sender, call: ContractCall, what: string, log: (line: string) => void): Promise<string> {
  const price = await owner.client.getGasPrice();
  const needed = OWNER_CALL_GAS * price * 3n;
  const held = await owner.client.getBalance({ address: owner.account.address });
  if (held < needed) {
    log(`sending ${formatEther(needed - held)} ETH to the upgrade key for the fee...`);
    const hash = await payer.wallet.sendTransaction({
      to: owner.account.address,
      value: needed - held,
      account: payer.account,
      chain: payer.wallet.chain,
    });
    await payer.client.waitForTransactionReceipt({ hash });
  }
  log(`${what}...`);
  const hash = await owner.wallet.writeContract({ ...call, account: owner.account, chain: owner.wallet.chain } as never);
  const receipt = await owner.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`The transaction ${hash} failed`);
  return hash;
}

/**
 * Puts this build's code behind each contract whose code differs. The new
 * code is deployed by the wallet; the switch is one transaction from the
 * upgrade key, which the wallet funds with ETH for it if it has none.
 */
export async function upgradeMarket(options: UpgradeOptions): Promise<Upgraded> {
  const { network, log } = options;
  const payer = senderOf(network, options.walletKey);
  const owner = senderOf(network, options.upgradeKey);
  const report = await inspectMarket(payer.client, options.registry);

  const upgraded: Upgraded = [];
  for (const name of ['escrow', 'registry'] as const) {
    const current = report[name];
    if (current.sameBuild) continue;
    if (current.owner !== lower(owner.account.address)) {
      throw new Error(`The ${name} contract is owned by ${current.owner}, not by the upgrade key given (${lower(owner.account.address)})`);
    }
    const earlier = options.deployed?.[name];
    let implementation: string;
    if (earlier !== undefined && (await isBuildCode(payer.client, name, earlier))) {
      log(`using the new code for the ${name} contract deployed before, at ${lower(earlier)}...`);
      implementation = lower(earlier);
    } else {
      log(`deploying new code for the ${name} contract...`);
      const bytecode = name === 'escrow' ? escrowBytecode : registryBytecode;
      implementation = (await deploy(payer, BUILD[name].abi, bytecode, [])).address;
      options.onDeployed?.(name, implementation);
    }
    const call = { address: current.address as Hex, abi: BUILD[name].abi, functionName: 'upgradeToAndCall', args: [implementation, '0x'] };
    await callAsOwner(payer, owner, call, `switching the ${name} contract to the new code`, log);
    upgraded.push(name);
  }
  return upgraded;
}
