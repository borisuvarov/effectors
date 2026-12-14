// A market as a whole: deploying it, checking the code behind its proxies,
// replacing that code with the upgrade key, and reading its state back from
// events.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpRequestError, RpcRequestError, encodeFunctionData, type Hex, type PublicClient } from 'viem';
import { escrowAbi, escrowActions, keyOf, registryCalls } from '@effectors/protocol';
import { escrowBytecode } from '../../packages/protocol/src/evm/artifacts.js';
import {
  MarketReader,
  accountOf,
  narrowerLogSpan,
  assertSameBuild,
  deployMarket,
  inspectMarket,
  isBuildCode,
  publicClientOf,
  readKeyFile,
  sendCall,
  upgradeMarket,
  walletClientOf,
} from '@effectors/protocol/node';
import { ANVIL_KEYS, newKey, prunedEndpoint } from '@effectors/protocol/testing';
import { REWARD, post, relay, startWorld, stopWorld, taskParams, type World } from './support.js';

let world: World;

beforeAll(async () => {
  world = await startWorld();
});

afterAll(async () => {
  await stopWorld(world);
});

describe('deploying', () => {
  it('runs this build behind both proxies, owned by the upgrade key', async () => {
    const report = await inspectMarket(world.anvil.client, world.market.registry);

    expect(report.escrow.sameBuild).toBe(true);
    expect(report.registry.sameBuild).toBe(true);
    expect(report.escrow.version).toBe('effectors-escrow/5');
    expect(report.escrow.owner).toBe(report.registry.owner);
    expect(report.escrow.owner).not.toBe(keyOf(accountOf(world.test.deployerKey)));
    expect(report.token).toMatchObject({ name: 'USD Coin', version: '2', decimals: 6 });
    assertSameBuild(report);
  });

  it('takes up an interrupted deployment where it stopped, and does nothing for a finished one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'effectors-deploy-'));
    try {
      const first = await deployMarket({ network: world.anvil.network, walletKey: ANVIL_KEYS[0]!, dir, log: () => {} });
      const again = await deployMarket({ network: world.anvil.network, walletKey: ANVIL_KEYS[0]!, dir, log: () => {} });

      expect(first.fresh).toBe(true);
      expect(again.fresh).toBe(false);
      expect(again.record).toEqual(first.record);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses code it was not built with', async () => {
    const report = await inspectMarket(world.anvil.client, world.market.registry);

    expect(() => assertSameBuild({ ...report, escrow: { ...report.escrow, sameBuild: false } })).toThrow(/escrow contract of this market runs code other/);
  });
});

describe('upgrading', () => {
  it('needs the upgrade key: nobody else can replace the code', async () => {
    const report = await inspectMarket(world.anvil.client, world.market.registry);
    const deployer = accountOf(world.test.deployerKey);
    const sender = { account: deployer, wallet: walletClientOf(world.anvil.network, deployer), client: publicClientOf(world.anvil.network) };
    const data = encodeFunctionData({ abi: escrowAbi, functionName: 'upgradeToAndCall', args: [report.escrow.implementation as Hex, '0x'] });

    await expect(sendCall(sender, world.market.escrow, data)).rejects.toThrow('Only the holder of the upgrade key can do this');
  });

  it('leaves a market alone when it already runs this build', async () => {
    const upgraded = await upgradeMarket({
      network: world.anvil.network,
      walletKey: ANVIL_KEYS[0]!,
      upgradeKey: readKeyFile(world.test.upgradeKeyFile)!,
      registry: world.market.registry,
      log: () => {},
    });

    expect(upgraded).toEqual([]);
  });

  it('switches to new code with the upgrade key and keeps the tasks', async () => {
    const now = await world.anvil.time();
    const id = await post(world, taskParams(now));
    const setCode = (address: string, code: Hex) => world.anvil.client.request({ method: 'anvil_setCode', params: [address, code] } as never);
    // Make the code behind the escrow proxy differ from the build, as an old release would.
    const before = await inspectMarket(world.anvil.client, world.market.registry);
    const code = (await world.anvil.client.getCode({ address: before.escrow.implementation as Hex }))!;
    await setCode(before.escrow.implementation, `${code.slice(0, -2)}${code.slice(-2) === '00' ? '01' : '00'}` as Hex);
    expect((await inspectMarket(world.anvil.client, world.market.registry)).escrow.sameBuild).toBe(false);

    const upgraded = await upgradeMarket({
      network: world.anvil.network,
      walletKey: ANVIL_KEYS[0]!,
      upgradeKey: readKeyFile(world.test.upgradeKeyFile)!,
      registry: world.market.registry,
      log: () => {},
    });

    expect(upgraded).toEqual(['escrow']);
    const after = await inspectMarket(world.anvil.client, world.market.registry);
    expect(after.escrow.sameBuild).toBe(true);
    expect(after.escrow.implementation).not.toBe(before.escrow.implementation);
    const task = await world.anvil.client.readContract({ address: world.market.escrow as Hex, abi: escrowAbi, functionName: 'getTask', args: [`0x${id}`] });
    expect(task.reward).toBe(REWARD);
  });

  it('switches to code an earlier run deployed, if it is this build\'s, and deploys anew otherwise', async () => {
    const setCode = (address: string, code: Hex) => world.anvil.client.request({ method: 'anvil_setCode', params: [address, code] } as never);
    const spoil = async () => {
      const report = await inspectMarket(world.anvil.client, world.market.registry);
      const code = (await world.anvil.client.getCode({ address: report.escrow.implementation as Hex }))!;
      await setCode(report.escrow.implementation, `${code.slice(0, -2)}${code.slice(-2) === '00' ? '01' : '00'}` as Hex);
    };
    const deployer = accountOf(ANVIL_KEYS[0]!);
    const wallet = walletClientOf(world.anvil.network, deployer);
    const hash = await wallet.deployContract({ abi: escrowAbi, bytecode: escrowBytecode, account: deployer, chain: wallet.chain });
    const earlier = (await world.anvil.client.waitForTransactionReceipt({ hash })).contractAddress!.toLowerCase();
    const upgrade = (deployed: Record<string, string>) => {
      const lines: string[] = [];
      const fresh: string[] = [];
      return upgradeMarket({
        network: world.anvil.network,
        walletKey: ANVIL_KEYS[0]!,
        upgradeKey: readKeyFile(world.test.upgradeKeyFile)!,
        registry: world.market.registry,
        deployed,
        onDeployed: (_, address) => fresh.push(address),
        log: (line) => lines.push(line),
      }).then(() => ({ lines, fresh }));
    };

    await spoil();
    const reused = await upgrade({ escrow: earlier });
    expect(reused.fresh).toEqual([]);
    expect(reused.lines[0]).toBe(`using the new code for the escrow contract deployed before, at ${earlier}...`);
    expect((await inspectMarket(world.anvil.client, world.market.registry)).escrow).toMatchObject({ implementation: earlier, sameBuild: true });

    // Code that is not this build's is not switched to.
    await spoil();
    const anew = await upgrade({ escrow: world.market.registry });
    expect(anew.fresh).toHaveLength(1);
    expect((await inspectMarket(world.anvil.client, world.market.registry)).escrow).toMatchObject({ implementation: anew.fresh[0], sameBuild: true });
  });

  it('takes for this build only the code it was built with, its own address included', async () => {
    const report = await inspectMarket(world.anvil.client, world.market.registry);
    const code = (await world.anvil.client.getCode({ address: report.escrow.implementation as Hex }))!;
    const self = report.escrow.implementation.slice(2).padStart(64, '0');
    // The build keeps its own address twice; a copy elsewhere must have the new address in both places.
    const copy = (address: string, second: string) => {
      const at = address.slice(2).padStart(64, '0');
      const parts = code.slice(2).split(self);
      expect(parts).toHaveLength(3);
      return `0x${parts[0]}${at}${parts[1]}${second}${parts[2]}` as Hex;
    };
    const honest = newKey().address;
    const tampered = newKey().address;
    await world.anvil.client.request({ method: 'anvil_setCode', params: [honest, copy(honest, honest.slice(2).padStart(64, '0'))] } as never);
    await world.anvil.client.request({ method: 'anvil_setCode', params: [tampered, copy(tampered, '0'.repeat(64))] } as never);

    expect(await isBuildCode(world.anvil.client, 'escrow', report.escrow.implementation)).toBe(true);
    expect(await isBuildCode(world.anvil.client, 'escrow', honest)).toBe(true);
    expect(await isBuildCode(world.anvil.client, 'escrow', tampered)).toBe(false);
  });
});

describe('reading the market from events', () => {
  it('holds the same records as the contracts, and picks up where its file left off', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'effectors-reader-'));
    const file = path.join(dir, 'market.json');
    const options = { chainId: world.market.chainId, confirmations: 0, logChunk: 3, file };
    try {
      const now = await world.anvil.time();
      const id = await post(world, taskParams(now));
      await relay(world, await escrowActions.claimSlot(world.alice, world.market, id));
      await relay(world, await escrowActions.submitResult(world.alice, world.market, id, '12'.repeat(32)));
      const server = accountOf(ANVIL_KEYS[2]!);
      const serverSender = { account: server, wallet: walletClientOf(world.anvil.network, server), client: publicClientOf(world.anvil.network) };
      await sendCall(serverSender, world.market.registry, registryCalls.announce('https://one.example/').data);
      await sendCall(serverSender, world.market.registry, registryCalls.flagTask(id, 6, null).data);

      const reader = await MarketReader.open(world.anvil.client, world.market.registry, options);
      expect(await reader.sync()).toBe(true);
      const task = reader.escrow().tasks.find((t) => t.id === id)!;
      expect(task).toMatchObject({ customer: keyOf(world.customer), claimed: 1, submitted: 1, payable: 1, reward: REWARD.toString() });
      expect(reader.escrow().slots.find((s) => s.taskId === id)).toMatchObject({
        executor: keyOf(world.alice),
        resultHash: '12'.repeat(32),
        status: 'submitted',
      });
      expect(reader.registry().servers).toContainEqual({ key: keyOf(server), url: 'https://one.example/' });
      expect(reader.registry().flags).toContainEqual(expect.objectContaining({ taskId: id, reason: 6, noteHash: null }));

      // A second reader starts from the file and reads only what is new.
      await relay(world, await escrowActions.rejectResult(world.customer, world.market, id, keyOf(world.alice), '34'.repeat(32)));
      await sendCall(serverSender, world.market.registry, registryCalls.withdraw().data);
      const later = await MarketReader.open(world.anvil.client, world.market.registry, options);
      expect(later.escrow().tasks.find((t) => t.id === id)?.payable).toBe(1);
      expect(await later.sync()).toBe(true);
      expect(later.escrow().tasks.find((t) => t.id === id)?.payable).toBe(0);
      expect(later.escrow().slots.find((s) => s.taskId === id)).toMatchObject({ status: 'rejected', rejectionHash: '34'.repeat(32) });
      // A server that left no longer stands behind its flags.
      expect(later.registry().flags.filter((flag) => flag.taskId === id)).toEqual([]);
      expect(await later.sync()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps only the flags of the servers it is told to, and reads again from the start when told to keep more', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'effectors-reader-'));
    const file = path.join(dir, 'market.json');
    const options = { chainId: world.market.chainId, confirmations: 0, logChunk: 1000, file };
    const sender = async () => {
      const { key, address } = newKey();
      await world.anvil.fund(address, 10n ** 18n);
      const account = accountOf(key);
      return { account, wallet: walletClientOf(world.anvil.network, account), client: publicClientOf(world.anvil.network) };
    };
    const trusted = await sender();
    const stranger = await sender();
    try {
      const id = await post(world, taskParams(await world.anvil.time()));
      for (const [server, url] of [[trusted, 'https://trusted.example/'], [stranger, 'https://stranger.example/']] as const) {
        await sendCall(server, world.market.registry, registryCalls.announce(url).data);
        await sendCall(server, world.market.registry, registryCalls.flagTask(id, 6, null).data);
      }
      const flagsOn = (reader: MarketReader) => reader.registry().flags.filter((flag) => flag.taskId === id).map((flag) => flag.server);

      // Every flag, as a reader made before the choice kept them.
      const everyone = await MarketReader.open(world.anvil.client, world.market.registry, options);
      await everyone.sync();
      expect(flagsOn(everyone).sort()).toEqual([keyOf(trusted.account), keyOf(stranger.account)].sort());

      // That copy, opened by a reader that keeps one server's flags: the others are dropped, nothing is read again.
      const logs: string[] = [];
      const one = await MarketReader.open(world.anvil.client, world.market.registry, { ...options, flagsFrom: [trusted.account.address], log: (line) => logs.push(line) });
      expect(flagsOn(one)).toEqual([keyOf(trusted.account)]);
      expect(await one.sync()).toBe(false);
      await sendCall(stranger, world.market.registry, registryCalls.flagTask(id, 7, null).data);
      expect(await one.sync()).toBe(false);
      expect(flagsOn(one)).toEqual([keyOf(trusted.account)]);
      expect(logs).toEqual([]);

      // Keeping a second server's flags too: the copy lacks them, so the chain is read again.
      const two = await MarketReader.open(world.anvil.client, world.market.registry, {
        ...options,
        flagsFrom: [trusted.account.address, stranger.account.address],
        log: (line) => logs.push(line),
      });
      expect(flagsOn(two)).toEqual([]);
      expect(logs).toEqual([expect.stringContaining('reading the chain again from the start')]);
      expect(await two.sync()).toBe(true);
      expect(two.registry().flags.filter((flag) => flag.taskId === id).map((flag) => [flag.server, flag.reason]).sort()).toEqual(
        [[keyOf(trusted.account), 6], [keyOf(stranger.account), 7]].sort(),
      );
    } finally {
      for (const server of [trusted, stranger]) await sendCall(server, world.market.registry, registryCalls.withdraw().data);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hands out what changed since it was last asked, and everything when asked to', async () => {
    const { key, address } = newKey();
    await world.anvil.fund(address, 10n ** 18n);
    const account = accountOf(key);
    const server = { account, wallet: walletClientOf(world.anvil.network, account), client: publicClientOf(world.anvil.network) };
    const registry = (call: { data: Hex }) => sendCall(server, world.market.registry, call.data);
    const reader = await MarketReader.open(world.anvil.client, world.market.registry, {
      chainId: world.market.chainId,
      confirmations: 0,
      logChunk: 1000,
      file: null,
      flagsFrom: [account.address],
    });
    await reader.sync();
    const first = reader.changes();
    expect(first.full).toBe(true);
    expect(first.escrow.tasks.length).toBeGreaterThan(0);

    const id = await post(world, taskParams(await world.anvil.time()));
    await relay(world, await escrowActions.claimSlot(world.bob, world.market, id));
    await registry(registryCalls.announce('https://one.example/'));
    await registry(registryCalls.flagTask(id, 6, null));
    await reader.sync();
    const flag = { taskId: id, server: keyOf(account), reason: 6, noteHash: null };
    expect(reader.changes()).toMatchObject({
      full: false,
      escrow: { tasks: [{ id, claimed: 1 }], slots: [{ taskId: id, executor: keyOf(world.bob) }] },
      servers: [{ key: keyOf(account), url: 'https://one.example/' }],
      serversGone: [],
      flags: [flag],
      flagsGone: [],
    });
    expect(reader.changes()).toEqual({ full: false, escrow: { tasks: [], slots: [] }, servers: [], serversGone: [], flags: [], flagsGone: [] });

    // A server that leaves no longer stands behind its flags; one that comes back does again.
    await registry(registryCalls.withdraw());
    await reader.sync();
    expect(reader.changes()).toMatchObject({ servers: [], serversGone: [keyOf(account)], flags: [], flagsGone: [flag] });
    await registry(registryCalls.announce('https://two.example/'));
    await reader.sync();
    expect(reader.changes()).toMatchObject({ servers: [{ url: 'https://two.example/' }], flags: [flag], flagsGone: [] });
    await registry(registryCalls.unflagTask(id));
    await reader.sync();
    expect(reader.changes()).toMatchObject({ flags: [], flagsGone: [flag] });

    // Flagged and taken back between two looks: nothing to hand out.
    await registry(registryCalls.flagTask(id, 7, null));
    await registry(registryCalls.unflagTask(id));
    await reader.sync();
    expect(reader.changes()).toMatchObject({ flags: [], flagsGone: [] });

    reader.resendAll();
    const all = reader.changes();
    expect(all.full).toBe(true);
    expect(all.escrow.tasks.find((task) => task.id === id)).toMatchObject({ claimed: 1 });
    expect(all.servers).toContainEqual({ key: keyOf(account), url: 'https://two.example/' });
    await registry(registryCalls.withdraw());
  });

  it('applies each event once when two callers ask it to read at the same time', async () => {
    const now = await world.anvil.time();
    const id = await post(world, taskParams(now));
    await relay(world, await escrowActions.claimSlot(world.bob, world.market, id));
    const reader = await MarketReader.open(world.anvil.client, world.market.registry, {
      chainId: world.market.chainId,
      confirmations: 0,
      logChunk: 1000,
      file: null,
    });

    await Promise.all([reader.sync(), reader.sync(), reader.sync()]);

    expect(reader.escrow().tasks.find((t) => t.id === id)?.claimed).toBe(1);
  });

  it('asks for fewer blocks at a time when the endpoint refuses a wide request for logs, without repeating the refused one', async () => {
    const now = await world.anvil.time();
    const id = await post(world, taskParams(now));
    const spans: number[] = [];
    const said: string[] = [];
    // Base's public endpoint answers a request for more than 200 blocks of logs
    // with HTTP 413 and says how many it gives; this one gives 4.
    const endpoint = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      const call = JSON.parse(body) as { id: number; method: string; params: { fromBlock: string; toBlock: string }[] };
      if (call.method === 'eth_getLogs') {
        const span = Number(BigInt(call.params[0]!.toBlock) - BigInt(call.params[0]!.fromBlock)) + 1;
        spans.push(span);
        if (span > 4) {
          response.writeHead(413, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, error: { code: -32614, message: 'eth_getLogs is limited to a 4 range' } }));
          return;
        }
      }
      const answer = await fetch(world.anvil.network.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(await answer.text());
    });
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    try {
      const client = publicClientOf({ ...world.anvil.network, rpc: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}` });
      const reader = await MarketReader.open(client, world.market.registry, {
        chainId: world.market.chainId,
        confirmations: 0,
        logChunk: 2000,
        file: null,
        log: (line) => said.push(line),
      });

      await reader.sync();

      expect(reader.escrow().tasks.some((t) => t.id === id)).toBe(true);
      // One wide request, refused once and not asked again: the transport's own retries would take half a minute.
      expect(spans.filter((span) => span > 4)).toHaveLength(1);
      expect(spans.slice(1).every((span) => span <= 4)).toBe(true);
      expect(said).toEqual(['the endpoint gives logs for fewer blocks at a time; asking for 4 at most']);
    } finally {
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    }
  });

  it.each([
    ['names its limit', new RpcRequestError({ body: {}, error: { code: -32614, message: 'eth_getLogs is limited to a 200 range' }, url: 'x' }), 200],
    ['names it in a sentence', new Error('Log response size exceeded. You can make eth_getLogs requests with up to a 500 block range.'), 500],
    ['answers 413 and nothing more', new HttpRequestError({ status: 413, url: 'x', body: {} }), 1000],
    ['says the range is too large', new Error('block range is too large'), 1000],
    ['names a limit no smaller than the request', new Error('eth_getLogs is limited to a 5000 range'), 1000],
  ])('narrows a request for 2000 blocks when the endpoint %s', (_name, error, span) => {
    expect(narrowerLogSpan(error, 2000)).toBe(span);
  });

  it('keeps the span for other failures, and stops at one block', () => {
    expect(narrowerLogSpan(new Error('fetch failed'), 2000)).toBeNull();
    expect(narrowerLogSpan(new RpcRequestError({ body: {}, error: { code: -32000, message: 'header not found' }, url: 'x' }), 2000)).toBeNull();
    expect(narrowerLogSpan(new Error('eth_getLogs is limited to a 200 range'), 1)).toBeNull();
  });

  it('keeps the hash of the block the market starts in, and asks for that block again only when the chain under its copy changed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'effectors-reader-'));
    const options = { chainId: world.market.chainId, confirmations: 0, logChunk: 1000, file: path.join(dir, 'market.json') };
    // Free plans of providers drop old blocks: this endpoint keeps none before the copy's last one.
    let oldest = 0n;
    const endpoint = await prunedEndpoint(world.anvil.network, () => oldest);
    const client = publicClientOf(endpoint.network);
    try {
      const snapshot = await world.anvil.snapshot();
      const now = await world.anvil.time();
      await post(world, taskParams(now));
      const first = await MarketReader.open(world.anvil.client, world.market.registry, options);
      const startHash = (await world.anvil.client.getBlock({ blockNumber: BigInt(first.startBlock) })).hash;
      expect(await first.startBlockHash()).toBe(startHash);
      await first.sync();
      oldest = BigInt(first.asOf.block!);

      const later = await MarketReader.open(client, world.market.registry, options);
      expect(await later.startBlockHash()).toBe(startHash);
      await later.sync();
      expect(endpoint.refused).toEqual([]);
      expect(endpoint.blocksAsked).not.toContain(BigInt(later.startBlock));

      // Another chain under the copy: what it says of the market's first block holds no longer, and that block is read again.
      await world.anvil.revert(snapshot);
      await world.anvil.setTime(now + 5);
      await world.anvil.setTime(now + 6);
      await world.anvil.setTime(now + 7);
      oldest = 0n;
      const elsewhere = await MarketReader.open(client, world.market.registry, options);
      expect(await elsewhere.startBlockHash()).toBe(startHash);
      expect(endpoint.blocksAsked).toContain(BigInt(elsewhere.startBlock));
    } finally {
      await endpoint.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the hash of the block the market starts in through a reading anew', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'effectors-reader-'));
    const options = { chainId: world.market.chainId, confirmations: 0, logChunk: 1000, file: path.join(dir, 'market.json') };
    let oldest = 0n;
    const endpoint = await prunedEndpoint(world.anvil.network, () => oldest);
    try {
      const reader = await MarketReader.open(world.anvil.client, world.market.registry, options);
      const startHash = await reader.startBlockHash();
      const snapshot = await world.anvil.snapshot();
      const now = await world.anvil.time();
      await post(world, taskParams(now));
      await reader.sync();

      // The chain changes under the copy while the reader runs: it reads the market again from its first block.
      await world.anvil.revert(snapshot);
      await world.anvil.setTime(now + 5);
      await world.anvil.setTime(now + 6);
      await world.anvil.setTime(now + 7);
      await reader.sync();

      // Opened again a year later, on an endpoint that no longer gives that block.
      oldest = BigInt(reader.asOf.block!);
      const later = await MarketReader.open(publicClientOf(endpoint.network), world.market.registry, options);
      expect(await later.startBlockHash()).toBe(startHash);
      expect(endpoint.blocksAsked).not.toContain(BigInt(later.startBlock));
    } finally {
      await endpoint.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads everything again when the chain under its copy changes', async () => {
    const reader = await MarketReader.open(world.anvil.client, world.market.registry, {
      chainId: world.market.chainId,
      confirmations: 0,
      logChunk: 1000,
      file: null,
    });
    await reader.sync();
    const snapshot = await world.anvil.snapshot();
    const now = await world.anvil.time();
    const id = await post(world, taskParams(now));
    await reader.sync();
    expect(reader.escrow().tasks.some((t) => t.id === id)).toBe(true);

    await world.anvil.revert(snapshot);
    // Build a different chain of the same height, so the block numbers match and only the hashes differ.
    await world.anvil.setTime(now + 5);
    await world.anvil.setTime(now + 6);
    await world.anvil.setTime(now + 7);
    await reader.sync();
    expect(reader.escrow().tasks.some((t) => t.id === id)).toBe(false);
  });
});
