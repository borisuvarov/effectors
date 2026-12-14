// The server's view of the chain: the two contracts of its market, read from
// their events, and the wallets it pays its users' fees from.
//
// The server wallet is the server's key in the registry and sends the
// server's own calls. A wallet sends one call at a time and waits for it, so
// a busy server sends its users' calls from several wallets at once: the
// server wallet and relay wallets made from its key. The server wallet keeps
// the relay wallets topped up with a little ETH, enough for some fifty calls.

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { formatEther, type Hex } from 'viem';
import {
  escrowAbi,
  normalAddress,
  readEscrowCall,
  type EscrowState,
  type MarketInfo,
  type RegistryCall,
  type RegistryState,
} from '@effectors/protocol';
import {
  CallRefused,
  CallUnconfirmed,
  LOCAL_NETWORK,
  MarketReader,
  type MarketChanges,
  accountOf,
  relayWalletKey,
  assertSameBuild,
  deployMarket,
  inspectMarket,
  marketInfo,
  publicClientOf,
  readMarketRecord,
  sendCall,
  testUsdcAbi,
  walletClientOf,
  type NetworkConfig,
  type PrivateKey,
  type Sender,
} from '@effectors/protocol/node';
import { Lanes, RelayRefused } from './limits.js';

export type ChainState = {
  escrow: EscrowState;
  registry: RegistryState;
  /** Block time of the last block the copy has read: nothing later is in it. */
  time: number;
  /** The last block the copy has read; null before the market's first. */
  block: number | null;
};

/** What changed in the copy of the market since the server last asked, or all of it: see `MarketChanges`. */
export type ChainChanges = MarketChanges & {
  /** Block time of the last block the copy has read: nothing later is in it. */
  time: number;
  /** The last block the copy has read; null before the market's first. */
  block: number | null;
};

/** A call the chain has applied: its transaction and the block it is in. */
export type Sent = { hash: string; block: number };

/**
 * The most gas the server pays for one call. Every call of a plain key costs
 * far less; the cap stops a call that would burn the server's ETH.
 */
export const RELAY_GAS_CAP = 400_000n;

/** A relay wallet is topped up when it holds less than this many calls at the gas cap... */
const REFILL_BELOW = 10n;
/** ...up to this many. */
const REFILL_TO = 50n;
/** How long a failed top-up waits before the next try, in milliseconds. */
const REFILL_RETRY_MS = 60_000;

export interface Chain {
  /** `local`, `base-sepolia` or `base`. */
  readonly network: string;
  readonly market: MarketInfo;
  /**
   * What tells this market from any other: the network, the registry, and the
   * block the market started in. A local network that is started again puts
   * a new market at the same addresses, in a different block.
   */
  readonly marketId: string;
  /** The address of the server's wallet: its key in the registry. */
  readonly serverKey: string;
  /** Calls the server's wallets are sending or have waiting. */
  readonly busy: number;
  /**
   * Gets the wallets ready before the server serves: looks at what the relay
   * wallets hold and tops up those that are short, waiting for the transfers.
   * Nothing is sent with one wallet, and nothing before this is called.
   */
  prepare(): Promise<void>;
  /** The whole copy of the market, brought up to date. */
  readState(): Promise<ChainState>;
  /**
   * What changed in the copy since the last call, brought up to date; all of
   * it on the first call. Anyone can add to the market, so a server that keeps
   * a copy of its own takes in only what changed.
   */
  readChanges(): Promise<ChainChanges>;
  /** Makes the next `readChanges` give the whole copy: for a caller who could not take in the last changes. */
  resendAll(): void;
  /**
   * Sends a call to the escrow contract that carries a user's signature,
   * paying its fee, and waits until the chain has applied it. Returns the
   * transaction and its block. Throws `RelayRefused` for a call the server
   * does not send or the contract refuses.
   */
  relay(data: string, onSent?: () => void): Promise<Sent>;
  /** Makes a registry call of the server's own and waits until the chain has applied it. */
  send(call: RegistryCall): Promise<Sent>;
  /** ETH the server's wallets can pay fees with together, in wei. */
  balance(): Promise<bigint>;
  /** What the network asks for a unit of gas now, in wei. */
  gasPrice(): Promise<bigint>;
  /** Mints test USDC for an address. Local network only. */
  faucet(address: string, units: bigint): Promise<string>;
  close(): Promise<void>;
}

/**
 * The file in the data folder that holds the copy of the market read from the
 * chain. It is kept in backups as well: without it a server reads the market
 * again from the block it starts in, which needs an endpoint that still gives
 * blocks that old.
 */
export const CHAIN_COPY_FILE = 'chain-copy.json';

export type EvmChainOptions = {
  network: NetworkConfig;
  /** Key of the server wallet. It needs ETH. */
  walletKey: PrivateKey;
  /** How many wallets send users' calls: the server wallet and relay wallets made from its key. 1 by default. */
  relayWallets?: number;
  /** Address of the registry contract. On the local network it may be left out: a market is deployed. */
  registryAddress: string | null;
  /** Where the copy of the market and a market deployed here are kept. */
  dataDir: string;
  /** How many calls may wait for the wallet before the server says it is busy. */
  maxWaiting: number;
  /** Servers whose flags the copy of the market keeps, besides this one's own. Anyone else's are passed over. */
  trustedServers?: string[];
  log: (line: string) => void;
};

export class EvmChain implements Chain {
  private readonly lanes: Lanes;
  /** What each wallet held when last looked at, in wei. */
  private readonly held: bigint[];
  /** The most one call may cost at the last known gas price, in wei. */
  private callCost = 0n;
  private priceAt = 0;
  private readonly refilling = new Set<number>();
  private refillAfter = 0;

  private constructor(
    readonly network: string,
    readonly market: MarketInfo,
    readonly marketId: string,
    private readonly senders: Sender[],
    private readonly reader: MarketReader,
    maxWaiting: number,
    private readonly log: (line: string) => void,
  ) {
    this.held = senders.map(() => 0n);
    this.lanes = new Lanes(senders.length, maxWaiting, (lane) => this.held[lane]! > 0n && this.held[lane]! >= 2n * this.callCost);
  }

  static async open(options: EvmChainOptions): Promise<EvmChain> {
    const { network, log } = options;
    const count = options.relayWallets ?? 1;
    const keys = [options.walletKey, ...Array.from({ length: count - 1 }, (_, i) => relayWalletKey(options.walletKey, i + 2))];
    const senders: Sender[] = keys.map((key) => {
      const account = accountOf(key);
      return { account, wallet: walletClientOf(network, account), client: publicClientOf(network) };
    });
    const [sender] = senders as [Sender];
    const { account } = sender;
    const chainId = await sender.client.getChainId();
    if (chainId !== network.chainId) {
      throw new Error(`The endpoint ${network.rpc} serves chain ${chainId}, not ${network.name} (${network.chainId})`);
    }
    const held = await sender.client.getBalance({ address: account.address });
    if (held === 0n) {
      throw new Error(
        `The server wallet (${account.address.toLowerCase()}) has no ETH, so it cannot pay any fee. ` +
          `Send ETH on ${network.name} to that address`,
      );
    }

    const registry = await EvmChain.findMarket(sender, options);
    const report = await inspectMarket(sender.client, registry);
    // A server built for other contracts would sign and send what they would refuse.
    assertSameBuild(report);
    const market = await marketInfo(sender.client, registry);
    const reader = await MarketReader.open(sender.client, registry, {
      chainId: network.chainId,
      confirmations: network.confirmations,
      logChunk: network.logChunk,
      file: path.join(options.dataDir, CHAIN_COPY_FILE),
      // A server acts on no one else's flags, and anyone can add a server and flag every task with it.
      flagsFrom: [account.address, ...(options.trustedServers ?? [])],
      log,
    });
    log(`the server wallet ${account.address.toLowerCase()} holds ${formatEther(held)} ETH`);
    // Read from the chain on the first start only, and kept with the copy of the market after that.
    const marketId = `${network.name}:${registry}:${await reader.startBlockHash()}`;
    const chain = new EvmChain(network.name, market, marketId, senders, reader, options.maxWaiting, log);
    if (senders.length > 1) {
      log(`users' calls go out from ${senders.length} wallets; relay wallets ${senders.slice(1).map((one) => one.account.address.toLowerCase()).join(', ')}`);
    }
    return chain;
  }

  async prepare(): Promise<void> {
    await this.lookAtWallets(true);
  }

  private static async findMarket(sender: Sender, options: EvmChainOptions): Promise<string> {
    const { network, log } = options;
    if (options.registryAddress !== null) return options.registryAddress;
    if (network.name !== LOCAL_NETWORK.name) {
      throw new Error('Set the address of the registry contract: a market is deployed automatically on the local network only');
    }

    // The local network starts empty, so the server brings its own market. It
    // is reused until the network is started again, or until the contracts
    // are built anew: nothing on a local market is worth keeping.
    const dir = path.join(options.dataDir, 'local-market');
    const record = existsSync(dir) ? readMarketRecord(path.join(dir, `market-${network.name}.json`)) : null;
    if (record?.registry) {
      const code = await sender.client.getCode({ address: record.registry as Hex });
      if (!code || code === '0x') {
        log('the local network was started again; deploying a new market');
      } else {
        const report = await inspectMarket(sender.client, record.registry).catch(() => null);
        if (report?.escrow.sameBuild && report.registry.sameBuild) {
          log(`market found: registry at ${record.registry}`);
          return record.registry;
        }
        log('the local market runs code of another build; deploying a new one');
      }
      rmSync(dir, { recursive: true, force: true });
    }
    mkdirSync(dir, { recursive: true });
    log('the local network has no market of this server yet; deploying one');
    const deployed = await deployMarket({ network, walletKey: options.walletKey, dir, log });
    log(`market deployed: escrow at ${deployed.record.escrow}, registry at ${deployed.record.registry}`);
    return deployed.record.registry;
  }

  private get sender(): Sender {
    return this.senders[0]!;
  }

  get serverKey(): string {
    return this.sender.account.address.toLowerCase();
  }

  /** The addresses of every wallet the server sends from. */
  get walletKeys(): string[] {
    return this.senders.map((one) => one.account.address.toLowerCase());
  }

  get busy(): number {
    return this.lanes.length;
  }

  /**
   * Reads what the relay wallets hold and tops up those running low, from the
   * server wallet. At start it waits for the top-ups; after a call it only
   * starts them.
   */
  private async lookAtWallets(waitForRefills: boolean, lanes?: number[]): Promise<void> {
    if (this.senders.length === 1) return;
    try {
      if (Date.now() - this.priceAt > 60_000) {
        this.callCost = (await this.sender.client.getGasPrice()) * RELAY_GAS_CAP;
        this.priceAt = Date.now();
      }
      for (const lane of lanes ?? [...this.senders.keys()].filter((one) => one > 0)) {
        this.held[lane] = await this.sender.client.getBalance({ address: this.senders[lane]!.account.address });
      }
    } catch (error) {
      this.log(`could not look at the relay wallets: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.lanes.wake();
    if (Date.now() < this.refillAfter) return;
    const refills: Promise<void>[] = [];
    for (let lane = 1; lane < this.senders.length; lane++) {
      if (this.refilling.has(lane) || this.held[lane]! >= REFILL_BELOW * this.callCost) continue;
      refills.push(this.refill(lane));
    }
    if (waitForRefills) await Promise.all(refills);
  }

  private async refill(lane: number): Promise<void> {
    this.refilling.add(lane);
    const to = this.senders[lane]!.account.address;
    try {
      await this.lanes.run(
        async () => {
          const value = REFILL_TO * this.callCost - (await this.sender.client.getBalance({ address: to }));
          if (value <= 0n) return;
          const hash = await this.sender.wallet.sendTransaction({ to, value, account: this.sender.account, chain: this.sender.wallet.chain });
          const receipt = await this.sender.client.waitForTransactionReceipt({ hash, timeout: 120_000 });
          if (receipt.status !== 'success') throw new Error(`the transfer in ${hash} failed`);
          this.log(`topped up relay wallet ${to.toLowerCase()} with ${formatEther(value)} ETH`);
        },
        { mainOnly: true },
      );
      this.held[lane] = await this.sender.client.getBalance({ address: to });
      this.lanes.wake();
    } catch (error) {
      this.refillAfter = Date.now() + REFILL_RETRY_MS;
      const reason = error instanceof Error ? error.message : String(error);
      this.log(`could not top up relay wallet ${to.toLowerCase()}: ${reason}`);
    } finally {
      this.refilling.delete(lane);
    }
  }

  async readState(): Promise<ChainState> {
    await this.reader.sync();
    const { time, block } = this.reader.asOf;
    return { escrow: this.reader.escrow(), registry: this.reader.registry(), time, block };
  }

  async readChanges(): Promise<ChainChanges> {
    await this.reader.sync();
    const { time, block } = this.reader.asOf;
    return { ...this.reader.changes(), time, block };
  }

  resendAll(): void {
    this.reader.resendAll();
  }

  /** The key whose signature a call carries. */
  private async signerOf(call: NonNullable<ReturnType<typeof readEscrowCall>>): Promise<string> {
    switch (call.functionName) {
      case 'postTask':
      case 'claimSlot':
      case 'submitResult':
      case 'collectPayout':
        return String(call.args[1]).toLowerCase();
      default: {
        // The customer of the task signs the rest.
        const task = await this.sender.client.readContract({
          address: this.market.escrow as Hex,
          abi: escrowAbi,
          functionName: 'getTask',
          args: [call.args[0] as Hex],
        });
        return task.customer.toLowerCase();
      }
    }
  }

  async relay(data: string, onSent?: () => void): Promise<Sent> {
    const call = readEscrowCall(data);
    if (call === null) throw new RelayRefused(422, 'The server sends calls to its escrow contract only');
    // A call without a signature is authorised by whoever sends it: here, the
    // server itself. Only signed calls are sent, so nobody can act as the server.
    const signature = call.args[call.args.length - 1];
    if (typeof signature !== 'string' || signature === '0x') {
      throw new RelayRefused(422, 'The server sends only calls signed by the key they belong to');
    }
    // Nothing is sent yet: a read that fails here leaves the call free to come back.
    const read = <T>(what: string, reading: Promise<T>): Promise<T> =>
      reading.catch((error: unknown) => {
        this.log(`reading ${what} for ${call.functionName} failed: ${error instanceof Error ? error.message : String(error)}`);
        throw new RelayRefused(502, 'The server could not read the chain just now. Try again in a minute');
      });
    const signer = await read('the signer', this.signerOf(call));
    if (this.walletKeys.includes(signer)) throw new RelayRefused(422, 'The server does not send calls of its own keys for others');
    // A contract wallet decides in its own code whether a signature is good,
    // and that code can cost any amount of gas or answer differently on chain
    // than when the call is tried. It sends its own calls. A key can take on
    // code at any time (EIP-7702), so this is looked at again right before the
    // call is tried, after its wait in the queue.
    const plainKey = async (client: Sender['client']) => {
      const code = await read('the code of the signer', client.getCode({ address: signer as Hex }));
      if (code !== undefined && code !== '0x') {
        throw new RelayRefused(422, 'The server sends calls of plain keys only; a contract wallet sends its own');
      }
    };
    await plainKey(this.sender.client);
    return this.lanes.run(async (lane) => {
      const sender = this.senders[lane]!;
      try {
        await plainKey(sender.client);
        return await sendCall(sender, this.market.escrow, data as Hex, { gasCap: RELAY_GAS_CAP, onSent });
      } catch (error) {
        if (error instanceof RelayRefused) throw error;
        if (error instanceof CallRefused) throw new RelayRefused(422, `The contract refuses this call: ${error.message}`);
        if (error instanceof CallUnconfirmed) {
          this.log(`sent ${call.functionName} in ${error.hash}; no confirmation yet`);
          throw new RelayRefused(504, `${error.message}. Look at the task again in a while before repeating anything`, false);
        }
        // The details stay in the server's log: they can name the server's endpoint.
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`sending ${call.functionName} failed: ${reason}`);
        throw new RelayRefused(502, 'The call could not be sent. Try again in a minute');
      } finally {
        // What this wallet holds now; and a top-up that failed before is tried again.
        void this.lookAtWallets(false, lane > 0 ? [lane] : []);
      }
    });
  }

  send(call: RegistryCall): Promise<Sent> {
    // The registry knows a server by the address that sends its calls.
    return this.lanes.run(() => sendCall(this.sender, this.market.registry, call.data), { mainOnly: true });
  }

  async balance(): Promise<bigint> {
    const held = await Promise.all(this.senders.map((one) => one.client.getBalance({ address: one.account.address })));
    return held.reduce((sum, one) => sum + one, 0n);
  }

  gasPrice(): Promise<bigint> {
    return this.sender.client.getGasPrice();
  }

  faucet(address: string, units: bigint): Promise<string> {
    if (this.network !== LOCAL_NETWORK.name) throw new RelayRefused(404, 'There is a faucet on the local network only');
    const recipient = normalAddress(address);
    if (recipient === null) throw new RelayRefused(400, `Not an address: ${address}`);
    return this.lanes.run(async () => {
      const hash = await this.sender.wallet.writeContract({
        address: this.market.token.address as Hex,
        abi: testUsdcAbi,
        functionName: 'mint',
        args: [recipient as Hex, units],
        account: this.sender.account,
        chain: this.sender.wallet.chain,
      });
      await this.sender.client.waitForTransactionReceipt({ hash });
      return hash;
    }, { mainOnly: true });
  }

  async close(): Promise<void> {
    await this.lanes.idle();
  }
}
