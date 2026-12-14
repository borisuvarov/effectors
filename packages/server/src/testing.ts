// Servers on a throwaway chain: each test gets its own anvil with a fresh
// market, the people who use it, and servers that follow it. For tests only.

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';
import {
  PHOTO_FILE_ID,
  encodeDocument,
  escrowAbi,
  escrowActions,
  keyOf,
  registryCalls,
  sha256Hex,
  type AnyDocument,
  type MarketInfo,
  type ProtocolDocument,
  type RegistryCall,
  type ResultManifest,
  type Signer,
  type TaskParams,
} from '@effectors/protocol';
import { accountOf, publicClientOf, sendCall, walletClientOf, type NetworkConfig, type PrivateKey, type Sender } from '@effectors/protocol/node';
import { ANVIL_KEYS, deployTestMarket, newKey, startAnvil, testPng, type Anvil, type TestMarket } from '@effectors/protocol/testing';
import { EvmChain, type Chain, type ChainChanges, type ChainState, type Sent } from './chain.js';
import type { ServerConfig } from './config.js';
import { startServer, type RunningServer } from './server.js';

export const T0 = 1_800_000_000;
export const OPERATOR_TOKEN = 'operator-token-for-tests-only';
export const REWARD = 5_000_000n;

const senderOf = (anvil: Anvil, key: PrivateKey): Sender => {
  const account = accountOf(key);
  return { account, wallet: walletClientOf(anvil.network, account), client: publicClientOf(anvil.network) };
};

let salts = 0;

/**
 * A chain with a market on it, and what people do there. Users' calls go
 * through a relayer of the test's own, not through a server under test.
 */
export class TestNet {
  private readonly dirs: string[] = [];
  private readonly chains: TestChain[] = [];

  private constructor(
    readonly anvil: Anvil,
    readonly test: TestMarket,
    private readonly relayer: Sender,
  ) {}

  static async create(): Promise<TestNet> {
    const anvil = await startAnvil(T0);
    const test = await deployTestMarket(anvil);
    return new TestNet(anvil, test, senderOf(anvil, ANVIL_KEYS[3]!));
  }

  get market(): MarketInfo {
    return this.test.market;
  }

  /** Sets the time of the next block and mines it. */
  setTime(seconds: number): Promise<void> {
    return this.anvil.setTime(seconds);
  }

  /** A wallet with ETH, as another server or someone who pays their own fees would have. */
  async wallet(): Promise<Sender & { key: PrivateKey; address: string }> {
    const fresh = newKey();
    await this.anvil.fund(fresh.address, 10n ** 18n);
    return { ...senderOf(this.anvil, fresh.key), key: fresh.key, address: fresh.address };
  }

  /**
   * The chain as a server sees it, with its own wallet and copy of the market.
   * The copy is kept in `dataDir` when one is given, as a server keeps it in
   * its data folder, and in a folder of its own otherwise.
   */
  async chainFor(
    walletKey: PrivateKey = ANVIL_KEYS[1]!,
    options: { relayWallets?: number; log?: (line: string) => void; network?: NetworkConfig; trustedServers?: string[]; dataDir?: string } = {},
  ): Promise<TestChain> {
    let dataDir = options.dataDir;
    if (dataDir === undefined) {
      dataDir = mkdtempSync(path.join(tmpdir(), 'effectors-chain-'));
      this.dirs.push(dataDir);
    }
    const inner = await EvmChain.open({
      network: options.network ?? this.anvil.network,
      walletKey,
      relayWallets: options.relayWallets ?? 1,
      registryAddress: this.market.registry,
      dataDir,
      maxWaiting: 5,
      trustedServers: options.trustedServers,
      log: options.log ?? (() => {}),
    });
    const chain = new TestChain(inner);
    this.chains.push(chain);
    return chain;
  }

  private escrow = (data: Hex) => sendCall(this.relayer, this.market.escrow, data);

  /** Mints the customer what the task locks and posts it. Returns the task id. */
  async post(customer: Signer, protocolHash: string, overrides: Partial<TaskParams> = {}): Promise<string> {
    const params: TaskParams = {
      salt: (++salts).toString(16).padStart(64, '0'),
      protocolHash,
      category: 1,
      reward: REWARD,
      slots: 2,
      claimDeadline: T0 + 100,
      submitDeadline: T0 + 200,
      reviewDeadline: T0 + 300,
      minPaid: 0,
      ...overrides,
    };
    await this.test.mintUsdc(keyOf(customer), params.reward * BigInt(params.slots));
    const { taskId, data } = await escrowActions.postTask(customer, this.market, params, { validAfter: 0, validBefore: T0 + 1_000_000 });
    await this.escrow(data);
    return taskId;
  }

  async claim(taskId: string, executor: Signer): Promise<void> {
    await this.escrow(await escrowActions.claimSlot(executor, this.market, taskId));
  }

  async submit(taskId: string, executor: Signer, resultHash: string): Promise<void> {
    await this.escrow(await escrowActions.submitResult(executor, this.market, taskId, resultHash));
  }

  async reject(taskId: string, customer: Signer, executor: string, reasonHash: string): Promise<void> {
    await this.escrow(await escrowActions.rejectResult(customer, this.market, taskId, executor, reasonHash));
  }

  /** Closes a task as it stands now, as a customer who has just read it signs. */
  async close(taskId: string, customer: Signer): Promise<void> {
    const task = await this.relayer.client.readContract({
      address: this.market.escrow as Hex,
      abi: escrowAbi,
      functionName: 'getTask',
      args: [`0x${taskId}`],
    });
    const reviewed = { claimed: task.claimed, submitted: task.submitted };
    await this.escrow(await escrowActions.closeTask(customer, this.market, taskId, reviewed, (await this.anvil.time()) + 3600));
  }

  async collect(taskId: string, executor: Signer, recipient: string): Promise<void> {
    await this.escrow(await escrowActions.collectPayout(executor, this.market, taskId, recipient));
  }

  async refund(taskId: string, customer: Signer, recipient: string): Promise<void> {
    await this.escrow(await escrowActions.refund(customer, this.market, taskId, recipient));
  }

  /** A registry call from another server's wallet. */
  async registry(server: Sender, call: RegistryCall): Promise<void> {
    await sendCall(server, this.market.registry, call.data);
  }

  announce = (server: Sender, url: string) => this.registry(server, registryCalls.announce(url));
  flag = (server: Sender, taskId: string, reason: number, noteHash: string | null) =>
    this.registry(server, registryCalls.flagTask(taskId, reason, noteHash));

  async stop(): Promise<void> {
    await Promise.all(this.chains.splice(0).map((chain) => chain.close()));
    await this.anvil.stop();
    this.test.cleanup();
    for (const dir of this.dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
}

/** A server's chain that counts what the server asks of it. */
export class TestChain implements Chain {
  /** How many times the server has read the chain. */
  reads = 0;
  /** Every call the server was asked to send. */
  readonly relayed: string[] = [];
  /** Makes the next changes handed out hold a flag no store takes, as a broken disk would refuse them. */
  spoilNextChanges = false;
  /** Makes the next call to send fail before anything goes out, as an endpoint that does not answer would. */
  failNextRelay = false;
  /** While set, every look at the chain fails, as it does while the endpoint is down. */
  unreadable = false;

  constructor(private readonly inner: EvmChain) {}

  get network() {
    return this.inner.network;
  }
  get market() {
    return this.inner.market;
  }
  get marketId() {
    return this.inner.marketId;
  }
  get serverKey() {
    return this.inner.serverKey;
  }
  get busy() {
    return this.inner.busy;
  }
  prepare(): Promise<void> {
    return this.inner.prepare();
  }
  readState(): Promise<ChainState> {
    this.reads += 1;
    return this.inner.readState();
  }
  async readChanges(): Promise<ChainChanges> {
    this.reads += 1;
    if (this.unreadable) throw new Error('the chain endpoint did not answer');
    const changes = await this.inner.readChanges();
    if (!this.spoilNextChanges) return changes;
    this.spoilNextChanges = false;
    const spoilt = { id: 'spoilt', taskId: 'spoilt', server: 'spoilt', reason: 'not a number' as unknown as number, noteHash: null };
    return { ...changes, flags: [...changes.flags, spoilt] };
  }
  resendAll(): void {
    this.inner.resendAll();
  }
  relay(data: string, onSent?: () => void): Promise<Sent> {
    this.relayed.push(data);
    if (this.failNextRelay) {
      this.failNextRelay = false;
      return Promise.reject(new Error('the chain endpoint did not answer'));
    }
    return this.inner.relay(data, onSent);
  }
  send(call: RegistryCall): Promise<Sent> {
    return this.inner.send(call);
  }
  balance(): Promise<bigint> {
    return this.inner.balance();
  }
  gasPrice(): Promise<bigint> {
    return this.inner.gasPrice();
  }
  faucet(address: string, units: bigint): Promise<string> {
    return this.inner.faucet(address, units);
  }
  close(): Promise<void> {
    return this.inner.close();
  }
}

export type TestServer = RunningServer & {
  url: string;
  dataDir: string;
  chain: TestChain;
  /** The clock the server reads, in seconds since the Unix epoch. */
  clock: { now: number };
  get(path: string, token?: string): Promise<{ status: number; body: any; headers: Headers }>;
  post(path: string, body?: unknown, token?: string): Promise<{ status: number; body: any; headers: Headers }>;
  put(hash: string, bytes: Uint8Array): Promise<{ status: number; body: any }>;
  /** Uploads a document under its own hash and returns the hash. */
  putDocument(document: AnyDocument): Promise<{ status: number; body: any; hash: string }>;
  bytes(hash: string): Promise<{ status: number; bytes: Uint8Array; headers: Headers }>;
  /** What the server wrote to its log. */
  logs: string[];
};

export const TEST_LIMITS: ServerConfig['limits'] = {
  relay: { burst: 3, perMinute: 1 },
  upload: { burst: 1000, perMinute: 1000 },
  maxWaiting: 5,
  relayCallsPerHour: 1000,
  chainReadSpacingMs: 0,
  lookOnRequestSeconds: 0,
  maxCallBytes: 4 * 1024,
  maxFileBytes: 1024 * 1024,
  maxDocumentFilesBytes: 4 * 1024 * 1024,
  minFreeBytes: 0,
  peerIdleMs: 15_000,
  peerHashMs: 120_000,
};

/** `fetch` wants to know the bytes are not shared memory; ours never are. */
export const asBody = (bytes: Uint8Array) => bytes as Uint8Array<ArrayBuffer>;

const dirs: string[] = [];
const servers: TestServer[] = [];
const nets: TestNet[] = [];

/** A chain with a fresh market for one test. `stopServers` stops it. */
export async function startTestNet(): Promise<TestNet> {
  const net = await TestNet.create();
  nets.push(net);
  return net;
}

/** Call from `afterEach`. */
export async function stopServers(): Promise<void> {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(nets.splice(0).map((net) => net.stop()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export async function startTestServer(
  net: TestNet,
  overrides: Partial<ServerConfig> = {},
  clock: { now: number } = { now: T0 },
  walletKey: PrivateKey = ANVIL_KEYS[1]!,
): Promise<TestServer> {
  const fresh = mkdtempSync(path.join(tmpdir(), 'effectors-server-test-'));
  dirs.push(fresh);
  const dataDir = overrides.dataDir ?? fresh;
  const relayWallets = overrides.relayWallets ?? 1;
  // The copy of the market goes in the data folder, as on a running server.
  const chain = await net.chainFor(walletKey, { relayWallets, network: overrides.network, trustedServers: overrides.trustedServers, dataDir });
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    network: net.anvil.network,
    walletKey,
    registryAddress: net.market.registry,
    publicUrl: null,
    policy: 'screen',
    trustedServers: [],
    operatorToken: OPERATOR_TOKEN,
    faucet: true,
    allowPrivatePeers: true,
    trustProxy: false,
    siteDir: null,
    // Tests look at the chain when they choose to.
    pollSeconds: 3600,
    clockMargin: 0,
    limits: TEST_LIMITS,
    ...overrides,
    relayWallets,
  };
  const logs: string[] = [];
  const running = await startServer({ config, chain, now: () => clock.now, log: (line) => logs.push(line) });
  const url = `http://127.0.0.1:${running.port}`;

  const ask = async (method: string, route: string, body?: unknown, token?: string) => {
    const response = await fetch(`${url}${route}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const put = async (hash: string, bytes: Uint8Array) => {
    const response = await fetch(`${url}/api/blobs/${hash}`, { method: 'PUT', body: asBody(bytes) });
    return { status: response.status, body: await response.json() };
  };

  const server: TestServer = {
    ...running,
    url,
    dataDir,
    chain,
    clock,
    get: (route, token) => ask('GET', route, undefined, token),
    post: (route, body, token) => ask('POST', route, body ?? {}, token),
    put,
    putDocument: async (document) => {
      const bytes = encodeDocument(document);
      const hash = await sha256Hex(bytes);
      return { ...(await put(hash, bytes)), hash };
    },
    bytes: async (hash) => {
      const response = await fetch(`${url}/api/blobs/${hash}`);
      return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()), headers: response.headers };
    },
    logs,
  };
  servers.push(server);
  return server;
}

/** A person with a key: a customer or an executor. */
export const person = (): Signer & { key: string } => {
  const { account } = newKey();
  return Object.assign(account, { key: keyOf(account) });
};

export const protocol = (overrides: Partial<ProtocolDocument> = {}): ProtocolDocument => ({
  schema: 'effectors.protocol/1',
  title: 'Discharge curve of a CR2032 cell under a 1 kΩ load',
  category: 'physical-measurement',
  objective: 'Measure how the voltage of a fresh CR2032 cell falls over 24 hours under a constant 1 kΩ load.',
  equipment: [{ name: 'Multimeter or data logger', specification: 'Resolution of 1 mV or better' }],
  materials: [{ name: 'CR2032 cell', quantity: '1' }],
  steps: [{ text: 'Connect the cell to the resistor and log the voltage every 60 s for 24 hours.' }],
  measurements: [{ id: 'v-end', name: 'Voltage after 24 hours', unit: 'V' }],
  resultFiles: [{ id: 'log', description: 'Voltage log', format: 'CSV with columns t_s, v_mV', required: true }],
  acceptance: ['The log covers 24 hours with no gap longer than 5 minutes.'],
  safety: { hazards: [], precautions: ['Do not short the cell.'] },
  ...overrides,
});

/**
 * A protocol with a marker of its own in every field that holds text, and the
 * markers: `shown` for the fields the site shows, `ids` for the ids it does not.
 */
export const markedProtocol = (): { document: ProtocolDocument; shown: string[]; ids: string[] } => {
  const shown: string[] = [];
  const ids: string[] = [];
  const mark = (into: string[] = shown) => {
    const marker = `mark-${shown.length + ids.length + 1}-z`;
    into.push(marker);
    return marker;
  };
  const document = protocol({
    title: mark(),
    objective: mark(),
    background: mark(),
    equipment: [{ name: mark(), specification: mark() }],
    materials: [{ name: mark(), quantity: mark(), specification: mark() }],
    steps: [{ text: mark() }],
    measurements: [{ id: mark(ids), name: mark(), unit: mark(), description: mark() }],
    resultFiles: [{ id: mark(ids), description: mark(), format: mark(), required: true }],
    acceptance: [mark()],
    safety: { hazards: [mark()], precautions: [mark()] },
    attachments: [{ name: mark(), sha256: createHash('sha256').update('marked').digest('hex'), size: 6, mediaType: mark(), description: mark() }],
  });
  return { document, shown, ids };
};

/** Three photos of the work: their bytes, and the entries a result lists them by. */
export const PHOTOS = [1, 2, 3].map((seed) => {
  const bytes = testPng(seed);
  const entry: ResultManifest['files'][number] = {
    name: `side-${seed}.png`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
    mediaType: 'image/png',
    answers: PHOTO_FILE_ID,
  };
  return { bytes, entry };
});

/** The entries of the three photos, for a result that lists its own files. */
export const photoEntries = (): ResultManifest['files'] => PHOTOS.map((photo) => ({ ...photo.entry }));

export const result = (
  taskId: string,
  executor: string,
  overrides: Partial<ResultManifest> = {},
): ResultManifest => ({
  schema: 'effectors.result/1',
  taskId,
  executor,
  summary: 'Logged for 24 h 10 min at 21 °C.',
  deviations: [],
  measurements: [{ id: 'v-end', value: 2.84, unit: 'V' }],
  files: photoEntries(),
  ...overrides,
});
