import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { ANVIL_KEYS } from '@effectors/protocol/testing';
import { BlobStore, NoRoom } from '../src/blobs.js';
import { ConfigError, configFromEnv } from '../src/config.js';
import { HourlyBudget, Lanes, RateLimiter, clientKey } from '../src/limits.js';
import { screen, textOf } from '../src/moderation.js';
import { isPrivateAddress, retryDelay } from '../src/peers.js';
import { markedProtocol, protocol, startTestNet, startTestServer, stopServers } from './support.js';
import { EvmChain, startServer } from '../src/index.js';

describe('configuration', () => {
  it('runs on the local network with no settings at all', () => {
    const config = configFromEnv({});

    expect(config).toMatchObject({
      host: '127.0.0.1',
      port: 3001,
      registryAddress: null,
      publicUrl: null,
      policy: 'screen',
      faucet: true,
      operatorToken: null,
      pollSeconds: 5,
    });
    expect(config.limits).toMatchObject({ chainReadSpacingMs: 1000, lookOnRequestSeconds: 0 });
    expect(config.network).toMatchObject({ name: 'local', chainId: 31337, rpc: 'http://127.0.0.1:8545' });
  });

  it('asks for a wallet and a market on a public network, and knows its public endpoint', () => {
    const sepolia = {
      EFFECTORS_NETWORK: 'base-sepolia',
      EFFECTORS_WALLET_KEY: `0x${'ab'.repeat(32)}`,
      EFFECTORS_REGISTRY: `0x${'CD'.repeat(20)}`,
    };

    expect(configFromEnv(sepolia)).toMatchObject({
      registryAddress: `0x${'cd'.repeat(20)}`,
      faucet: false,
      allowPrivatePeers: false,
      network: { chainId: 84532, rpc: 'https://sepolia.base.org' },
      // An endpoint's quota is spent on scheduled looks; the server looks after its own calls besides.
      pollSeconds: 180,
    });
    expect(configFromEnv(sepolia).limits).toMatchObject({ chainReadSpacingMs: 1000, lookOnRequestSeconds: 30 });
    expect(configFromEnv({ ...sepolia, EFFECTORS_POLL_SECONDS: '5' }).pollSeconds).toBe(5);
    expect(configFromEnv({ ...sepolia, EFFECTORS_RPC_URL: 'https://rpc.example/key' }).network.rpc).toBe('https://rpc.example/key');
    for (const name of ['EFFECTORS_WALLET_KEY', 'EFFECTORS_REGISTRY']) {
      expect(() => configFromEnv({ ...sepolia, [name]: '' }), name).toThrow(ConfigError);
    }
    expect(() => configFromEnv({ ...sepolia, EFFECTORS_FAUCET: '1' })).toThrow(/local network only/);
    expect(() => configFromEnv({ ...sepolia, EFFECTORS_NETWORK: 'preprod' })).toThrow(/EFFECTORS_NETWORK must be one of/);
  });

  it.each([
    ['EFFECTORS_PORT', 'eighty'],
    ['EFFECTORS_LISTING', 'strict'],
    ['EFFECTORS_PUBLIC_URL', 'north.example'],
    ['EFFECTORS_TRUSTED_SERVERS', 'north,south'],
    ['EFFECTORS_OPERATOR_TOKEN', 'short'],
    ['EFFECTORS_WALLET_KEY', 'ab'.repeat(32)],
    ['EFFECTORS_REGISTRY', 'cd'.repeat(32)],
    ['EFFECTORS_RPC_URL', 'rpc.example'],
    ['EFFECTORS_TRUST_PROXY', 'yes'],
  ])('refuses %s=%s', (name, value) => {
    expect(() => configFromEnv({ [name]: value })).toThrow(ConfigError);
  });
});

describe('the word list', () => {
  it('lets ordinary bench work through', () => {
    expect(screen(protocol())).toBeNull();
    expect(
      screen(
        protocol({
          title: 'Frequency response of a passive RC low-pass filter',
          objective: 'Measure gain and phase from 10 Hz to 100 kHz and compare with the model.',
          steps: [{ text: 'Sweep the generator, record input and output amplitude on the oscilloscope.' }],
        }),
      ),
    ).toBeNull();
  });

  it.each([
    'Culture bacteria from a soil sample',
    'Synthesize the compound, distill it and weigh the yield',
    'Weigh twenty laboratory mice before and after the diet',
    'Count the eggs a zebrafish lays in a week',
    'Измерить рост бактерий на меди',
    'Синтезировать соединение и измерить концентрацию глюкозы',
    'Ответить на вопрос: сколько весит образец?',
  ])('lets "%s" through', (text) => {
    expect(screen(protocol({ steps: [{ text }] }))).toBeNull();
  });

  it.each([
    ['Ask ten volunteers to rate the noise', 'volunteers'],
    ['Measure the heart rate of a resting dog', 'dog'],
    ['Test the lock picking resistance of the cylinder', 'lock picking'],
    ['Ship the sample to the address below', 'Ship the sample'],
    ['Взять образцы крови у трёх человек', 'образцы крови'],
    ['Измерить температуру кролика', 'кролик'],
    ['Отправьте образец по почте', 'Отправьте образ'],
    ['Напишите отзыв о товаре', 'Напишите отзыв'],
  ])('picks out "%s"', (text, word) => {
    expect(screen(protocol({ steps: [{ text }] }))).toContain(`"${word}"`);
  });
});

describe('what the word list reads', () => {
  it('reads every field the site shows', () => {
    const { document, shown } = markedProtocol();
    const text = textOf(document);
    for (const marker of shown) expect(text).toContain(marker);
  });

  it('picks out a word in a unit or in the description of an attachment', () => {
    const attachment = { name: 'notes.pdf', sha256: 'a'.repeat(64), size: 10, mediaType: 'application/pdf' };
    expect(screen(protocol({ attachments: [{ ...attachment, description: 'Ship the sample to the address below' }] }))).toContain('"Ship the sample"');
    expect(screen(protocol({ measurements: [{ id: 'v', name: 'Weight', unit: 'grams of the dog' }] }))).toContain('"dog"');
  });
});

describe('addresses of other servers', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', 'fec0::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1', '2002:7f00:1::1', '2001:0:1::1', 'not-an-address'])(
    'treats %s as private',
    (address) => {
      expect(isPrivateAddress(address)).toBe(true);
    },
  );

  it.each(['93.184.216.34', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946', '::ffff:8.8.8.8'])(
    'treats %s as public',
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    },
  );

  it('backs off from 15 seconds to an hour', () => {
    expect([0, 1, 2, 3, 20].map(retryDelay)).toEqual([15, 30, 60, 120, 3600]);
  });
});

describe('telling clients apart', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::1', '::1'],
    ['2001:db8:1:2:aaaa::1', '2001:db8:1:2::/64'],
    ['2001:DB8:1:2:bbbb:cccc:dddd:eeee', '2001:db8:1:2::/64'],
    ['2001:0db8:0001:0002::', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['2001:db8:1::5:6:7', '2001:db8:1:0::/64'],
    ['64:ff9b::192.0.2.1', '64:ff9b:0:0::/64'],
    ['fe80::5055:55ff:fe92:e8d7%eth0', 'fe80:0:0:0::/64'],
    ['unknown', 'unknown'],
  ])('counts %s as %s', (address, key) => {
    expect(clientKey(address)).toBe(key);
  });
});

describe('sending calls', () => {
  it('gives each client a burst, then a steady rate', () => {
    let now = 0;
    const limiter = new RateLimiter({ burst: 2, perMinute: 6 }, () => now);

    expect([limiter.take('a').ok, limiter.take('a').ok]).toEqual([true, true]);
    expect(limiter.take('a')).toEqual({ ok: false, retryAfter: 10 });
    expect(limiter.take('b').ok).toBe(true);

    now = 10_000;
    expect(limiter.take('a').ok).toBe(true);
    expect(limiter.take('a').ok).toBe(false);
  });

  it('pays for so many calls in an hour, from everyone together', () => {
    let now = 0;
    const budget = new HourlyBudget(2, () => now);

    expect(budget.waitSeconds()).toBe(0);
    budget.charge();
    now = 600_000;
    budget.charge();
    expect(budget.waitSeconds()).toBe(3000);

    // An hour after the first call, one more fits.
    now = 3_599_999;
    expect(budget.waitSeconds()).toBe(1);
    now = 3_600_000;
    expect(budget.waitSeconds()).toBe(0);
    budget.charge();
    expect(budget.waitSeconds()).toBe(600);
  });

  it('runs wallet jobs one at a time and turns newcomers away when the line is long', async () => {
    const lanes = new Lanes(1, 2);
    const order: string[] = [];
    const job = (name: string, ms: number) => () =>
      new Promise<string>((resolve) => setTimeout(() => (order.push(name), resolve(name)), ms));

    const first = lanes.run(job('slow', 30));
    const second = lanes.run(job('fast', 1));

    expect(lanes.length).toBe(2);
    expect(() => lanes.run(job('third', 1))).toThrow(/busy/);
    expect(await Promise.all([first, second])).toEqual(['slow', 'fast']);
    expect(order).toEqual(['slow', 'fast']);
    expect(lanes.length).toBe(0);
  });

  it('keeps the line moving after a job fails', async () => {
    const lanes = new Lanes(1, 5);

    const failed = lanes.run(() => Promise.reject(new Error('no ETH')));
    const next = lanes.run(() => Promise.resolve('sent'));

    await expect(failed).rejects.toThrow('no ETH');
    expect(await next).toBe('sent');
  });

  it('runs one job per wallet at once, keeping the server wallet for the jobs that need it', async () => {
    const lanes = new Lanes(3, 10);
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const job = (name: string) => (lane: number) =>
      new Promise<number>((resolve) => {
        started.push(`${name}@${lane}`);
        finish.set(name, () => resolve(lane));
      });

    const a = lanes.run(job('a'));
    const b = lanes.run(job('b'));
    const own = lanes.run(job('own'), { mainOnly: true });
    const c = lanes.run(job('c'));
    await Promise.resolve();
    await Promise.resolve();

    // Relay wallets first; the server wallet goes to its own job, and c waits.
    expect(started).toEqual(['a@1', 'b@2', 'own@0']);
    expect(lanes.length).toBe(4);
    finish.get('b')!();
    expect(await b).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toContain('c@2');
    for (const name of ['a', 'own', 'c']) finish.get(name)!();
    expect(await Promise.all([a, own, c])).toEqual([1, 0, 2]);
    await lanes.idle();
    expect(lanes.length).toBe(0);
  });

  it('passes over a wallet that cannot pay, and wakes the line when it can', async () => {
    let canPay = false;
    const lanes = new Lanes(2, 10, () => canPay);
    let release!: () => void;
    const first = lanes.run((lane) => new Promise<number>((resolve) => (release = () => resolve(lane))));
    const second = lanes.run(async (lane) => lane);
    await Promise.resolve();
    await Promise.resolve();

    expect(lanes.length).toBe(2);
    canPay = true;
    lanes.wake();
    expect(await second).toBe(1);
    release();
    expect(await first).toBe(0);
  });
});

describe('the data folder', () => {
  afterEach(stopServers);

  it('stops writing a file when the disk runs short of the room kept free, and leaves nothing behind', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'effectors-blobs-'));
    try {
      let looks = 0;
      // Room for the first look and the second, then none: as if other writes had filled the disk meanwhile.
      const blobs = new BlobStore(dir, () => ++looks <= 2);
      const bytes = Buffer.alloc(5 * 1024 * 1024, 1);
      const chunks = () => Readable.from(Array.from({ length: 80 }, (_, n) => bytes.subarray(n * 65_536, (n + 1) * 65_536)));

      await expect(blobs.put(createHash('sha256').update(bytes).digest('hex'), bytes.length, chunks())).rejects.toThrow(NoRoom);
      expect(looks).toBe(3);
      looks = 0;
      await expect(blobs.scratch(chunks(), bytes.length)).rejects.toThrow(NoRoom);
      expect(readdirSync(path.join(dir, 'tmp'))).toEqual([]);

      // With room, the same file is kept.
      const roomy = new BlobStore(dir);
      expect(await roomy.put(createHash('sha256').update(bytes).digest('hex'), bytes.length, chunks())).toBe(bytes.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('belongs to one market and refuses to serve another', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const { dataDir } = server;
    await server.close();

    const other = await startTestNet();
    const chain = await other.chainFor();
    const config = { ...configFromEnv({}), dataDir, port: 0, registryAddress: other.market.registry };

    await expect(startServer({ config, chain, log: () => {} })).rejects.toThrow(/belongs to another market/);
  });

  it('is set aside, not refused, when the server brought its own market to a local network and that market is gone', async () => {
    const net = await startTestNet();
    const server = await startTestServer(net);
    const { dataDir } = server;
    await server.close();

    // The local network was started again: the server deploys a new market, as it does when no registry is set.
    const fresh = await startTestNet();
    const chain = await fresh.chainFor();
    const lines: string[] = [];
    const config = { ...configFromEnv({}), dataDir, port: 0, registryAddress: null };
    const again = await startServer({ config, chain, log: (line) => lines.push(line) });
    try {
      const aside = readdirSync(dataDir).filter((name) => name.startsWith('market-'));
      expect(aside).toHaveLength(1);
      expect(readdirSync(path.join(dataDir, aside[0]!))).toContain('server.sqlite');
      expect(lines.join('\n')).toMatch(/held a local market that is gone/);
      const info = (await (await fetch(`http://127.0.0.1:${again.port}/api/config`)).json()) as { market: { registry: string } };
      expect(info.market.registry).toBe(fresh.market.registry);
    } finally {
      await again.close();
    }
  });

  it('gets a new local market when the one the server brought runs code of another build', async () => {
    const net = await startTestNet();
    const { key } = await net.wallet();
    const dataDir = mkdtempSync(path.join(tmpdir(), 'effectors-local-market-'));
    const lines: string[] = [];
    const open = () =>
      EvmChain.open({
        network: net.anvil.network,
        walletKey: key,
        relayWallets: 1,
        registryAddress: null,
        dataDir,
        maxWaiting: 5,
        log: (line) => lines.push(line),
      });
    try {
      const first = await open();
      const old = first.market;
      await first.close();

      // The contracts were built again since: the escrow behind its proxy is not this build's code.
      const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
      const implementation = `0x${(await net.anvil.client.getStorageAt({ address: old.escrow as `0x${string}`, slot }))!.slice(26)}` as const;
      const code = await net.anvil.client.getCode({ address: implementation });
      await net.anvil.client.request({ method: 'anvil_setCode' as never, params: [implementation, `${code}00`] as never });

      const second = await open();
      await second.close();
      expect(second.market.registry).not.toBe(old.registry);
      expect(lines.join('\n')).toContain('the local market runs code of another build; deploying a new one');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('is known by the address of its wallet', async () => {
    const server = await startTestServer(await startTestNet());

    expect(server.serverKey).toBe(privateKeyToAccount(ANVIL_KEYS[1]!).address.toLowerCase());
  });
});
