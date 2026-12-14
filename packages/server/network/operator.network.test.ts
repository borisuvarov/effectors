// An operator's way to a market, with the programs as an operator runs them:
// `npm run wallet`, `npm run market` and two servers started with
// `npm run server`, each a process of its own, on a local chain.
//
// The test starts its own chain (anvil from Foundry).

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServerClient, escrowActions, hashDocument, type ProtocolDocument } from '@effectors/protocol';
import { accountOf, relayWalletKey, type PrivateKey } from '@effectors/protocol/node';
import { newKey, startAnvil, type Anvil } from '@effectors/protocol/testing';

const tsx = path.resolve('node_modules/.bin/tsx');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const protocol: ProtocolDocument = {
  schema: 'effectors.protocol/1',
  title: 'Leakage current of a 100 µF electrolytic capacitor at rated voltage',
  category: 'electronics',
  objective: 'Measure the leakage current of a new 100 µF 25 V capacitor after five minutes at 25 V.',
  equipment: [{ name: 'Bench supply and a multimeter on the µA range' }],
  materials: [{ name: 'Capacitor 100 µF 25 V', quantity: '1' }],
  steps: [{ text: 'Charge the capacitor to 25 V through 1 kΩ and read the current after five minutes.' }],
  measurements: [{ id: 'leakage', name: 'Leakage current after five minutes', unit: 'µA' }],
  resultFiles: [{ id: 'log', description: 'Current over time', format: 'CSV with columns t_s, i_uA', required: true }],
  acceptance: ['The reading is taken after at least five minutes at 25 V.'],
  safety: { hazards: [], precautions: ['Discharge the capacitor through a resistor before touching it.'] },
};

describe("an operator's way to a market", () => {
  let anvil: Anvil;
  const dirs: string[] = [];
  const children: ChildProcess[] = [];
  let walletKey: string;
  let marketDir: string;
  let registry: string;

  const folder = (name: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), `effectors-${name}-`));
    dirs.push(dir);
    return dir;
  };

  /** Runs one of the operator's commands to the end. */
  const run = (script: string, args: string[], env: Record<string, string>) => {
    const done = spawnSync(tsx, [path.resolve(script), ...args], {
      env: { ...process.env, EFFECTORS_RPC_URL: anvil.network.rpc, ...env },
      encoding: 'utf8',
      timeout: 120_000,
    });
    return { status: done.status, out: `${done.stdout}${done.stderr}` };
  };

  /** Starts `npm run server` with these settings and waits until it answers. */
  const serve = async (env: Record<string, string>): Promise<ServerClient> => {
    const child = spawn(tsx, [path.resolve('packages/server/src/main.ts')], {
      env: { ...process.env, EFFECTORS_RPC_URL: anvil.network.rpc, EFFECTORS_POLL_SECONDS: '1', EFFECTORS_CLOCK_MARGIN: '0', ...env },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    children.push(child);
    const api = new ServerClient(`http://127.0.0.1:${env['EFFECTORS_PORT']}`);
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) throw new Error(`The server stopped with code ${child.exitCode}`);
      try {
        await api.info();
        return api;
      } catch {
        await sleep(500);
      }
    }
    throw new Error('The server did not answer within a minute');
  };

  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean, seconds = 60): Promise<T> => {
    let value = await read();
    for (let i = 0; i < seconds * 2 && !done(value); i++) {
      await sleep(500);
      value = await read();
    }
    return value;
  };

  beforeAll(async () => {
    anvil = await startAnvil();
    marketDir = folder('market');
  });

  afterAll(async () => {
    for (const child of children) child.kill();
    await anvil?.stop();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('makes a wallet key, and shows what the wallet holds once ETH arrives', async () => {
    const made = run('packages/server/src/wallet-cli.ts', ['new'], {});
    expect(made.status).toBe(0);
    walletKey = /EFFECTORS_WALLET_KEY=(0x[0-9a-f]{64})/.exec(made.out)![1]!;
    const address = /address\s+(0x[0-9a-f]{40})/.exec(made.out)![1]!;

    await anvil.fund(address, 10n ** 18n);
    const shown = run('packages/server/src/wallet-cli.ts', ['show'], { EFFECTORS_WALLET_KEY: walletKey });
    expect(shown.status).toBe(0);
    expect(shown.out).toContain(address);
    expect(shown.out).toMatch(/ETH\s+1\b/);
  });

  it('deploys a market from that wallet, keeping the upgrade key and the record on disk', () => {
    const env = { EFFECTORS_WALLET_KEY: walletKey, EFFECTORS_MARKET_DIR: marketDir };
    const deployed = run('packages/server/src/market-cli.ts', ['deploy'], env);

    expect(deployed.status).toBe(0);
    expect(deployed.out).toContain('A market is deployed on local.');
    registry = /EFFECTORS_REGISTRY=(0x[0-9a-f]{40})/.exec(deployed.out)![1]!;
    expect(statSync(path.join(marketDir, 'upgrade-key')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path.join(marketDir, 'market-local.json'), 'utf8'))).toMatchObject({ registry });

    const again = run('packages/server/src/market-cli.ts', ['deploy'], env);
    expect(again.out).toContain('already records a market on local; nothing was deployed');
  });

  it('finds the code of this build at the registry address, owned by the saved key', () => {
    const shown = run('packages/server/src/market-cli.ts', ['show'], { EFFECTORS_MARKET_DIR: marketDir });

    expect(shown.status).toBe(0);
    expect(shown.out.match(/code: the same as in this build/g)).toHaveLength(2);
    expect(shown.out.match(/\(the key in the market folder\)/g)).toHaveLength(2);

    const upgraded = run('packages/server/src/market-cli.ts', ['upgrade'], { EFFECTORS_WALLET_KEY: walletKey, EFFECTORS_MARKET_DIR: marketDir });
    expect(upgraded.out).toContain('runs the code of this build already; nothing was changed');
  });

  it('keeps the upgrade key encrypted, and opens it with the password only', () => {
    const cli = 'packages/server/src/market-cli.ts';
    const password = 'a long password for the tests';
    const env = { EFFECTORS_WALLET_KEY: walletKey, EFFECTORS_MARKET_DIR: marketDir, EFFECTORS_UPGRADE_PASSWORD: password };
    const plain = path.join(marketDir, 'upgrade-key');
    const encrypted = path.join(marketDir, 'upgrade-key.json');
    const key = readFileSync(plain, 'utf8').trim();

    expect(run(cli, ['encrypt-key'], { ...env, EFFECTORS_UPGRADE_PASSWORD: 'too short' }).out).toContain(
      'EFFECTORS_UPGRADE_PASSWORD must have at least 12 characters',
    );
    const made = run(cli, ['encrypt-key'], env);
    expect(made.status).toBe(0);
    expect(made.out).toContain('delete the unencrypted file and every copy of it');
    expect(statSync(encrypted).mode & 0o777).toBe(0o600);
    expect(readFileSync(encrypted, 'utf8')).not.toContain(key.slice(2));
    expect(run(cli, ['encrypt-key'], env).out).toContain('exists already; it was left as it is');

    // From here on only the encrypted copy is there.
    rmSync(plain);
    const noPassword = run(cli, ['upgrade'], { EFFECTORS_WALLET_KEY: walletKey, EFFECTORS_MARKET_DIR: marketDir });
    expect(noPassword.status).toBe(1);
    expect(noPassword.out).toContain('run this in a terminal, or set EFFECTORS_UPGRADE_PASSWORD');
    const wrong = run(cli, ['upgrade'], { ...env, EFFECTORS_UPGRADE_PASSWORD: 'not the password at all' });
    expect(wrong.status).toBe(1);
    expect(wrong.out).toContain('The password does not open the keystore');

    const opened = run(cli, ['upgrade'], env);
    expect(opened.status).toBe(0);
    expect(opened.out).toContain('runs the code of this build already; nothing was changed');
    const shown = run(cli, ['show'], { EFFECTORS_MARKET_DIR: marketDir });
    expect(shown.out.match(/\(the key in the market folder\)/g)).toHaveLength(2);

    // A market on another network gets a key of its own, never this one.
    const elsewhere = run(cli, ['deploy'], { ...env, EFFECTORS_NETWORK: 'base-sepolia' });
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.out).toContain('holds the upgrade key of another market. A new market gets a new key');
  });

  it('runs two servers of the market that find each other and share a task', async () => {
    const port = 41_000 + Math.floor(Math.random() * 1000);
    const second = newKey();
    await anvil.fund(second.address, 10n ** 18n);
    const north = await serve({
      EFFECTORS_WALLET_KEY: walletKey,
      EFFECTORS_RELAY_WALLETS: '3',
      EFFECTORS_REGISTRY: registry,
      EFFECTORS_PORT: String(port),
      EFFECTORS_PUBLIC_URL: `http://127.0.0.1:${port}/`,
      EFFECTORS_DATA_DIR: folder('north'),
      EFFECTORS_LISTING: 'open',
    });
    const south = await serve({
      EFFECTORS_WALLET_KEY: second.key,
      EFFECTORS_REGISTRY: registry,
      EFFECTORS_PORT: String(port + 1),
      EFFECTORS_PUBLIC_URL: `http://127.0.0.1:${port + 1}/`,
      EFFECTORS_DATA_DIR: folder('south'),
      EFFECTORS_LISTING: 'open',
    });

    const listed = await until(() => south.servers(), (list) => list.servers.length === 2);
    expect(listed.servers.map((entry) => entry.url).sort()).toEqual([`http://127.0.0.1:${port}/`, `http://127.0.0.1:${port + 1}/`]);

    // A third server with the first one's wallets, and no address of its own,
    // finds the first at the address the registry gives and stays down
    // without sending anything, though one of its relay wallets is empty.
    const serverWallet = accountOf(walletKey as PrivateKey).address;
    const relay = accountOf(relayWalletKey(walletKey as PrivateKey, 2)).address;
    const relayHeld = await anvil.client.getBalance({ address: relay });
    const setBalance = (wei: bigint) => anvil.client.request({ method: 'anvil_setBalance' as never, params: [relay, `0x${wei.toString(16)}`] as never });
    await setBalance(0n);
    const sentBefore = await anvil.client.getTransactionCount({ address: serverWallet });
    const twin = run('packages/server/src/main.ts', [], {
      EFFECTORS_WALLET_KEY: walletKey,
      EFFECTORS_RELAY_WALLETS: '3',
      EFFECTORS_REGISTRY: registry,
      EFFECTORS_PORT: String(port + 2),
      EFFECTORS_DATA_DIR: folder('twin'),
    });
    expect(twin.status).toBe(1);
    expect(twin.out).toContain(`already runs at http://127.0.0.1:${port}/`);
    expect(await anvil.client.getTransactionCount({ address: serverWallet })).toBe(sentBefore);
    await setBalance(relayHeld);

    // A customer posts through the first server and gives it the protocol; the second learns of both on its own.
    const info = await north.info();
    const customer = newKey().account;
    await north.faucet(customer.address.toLowerCase());
    const now = Math.floor(Date.now() / 1000);
    const { taskId, data } = await escrowActions.postTask(
      customer,
      info.market,
      {
        salt: '0a'.repeat(32),
        protocolHash: await hashDocument(protocol),
        category: 3,
        reward: 5_000_000n,
        slots: 1,
        claimDeadline: now + 3600,
        submitDeadline: now + 7200,
        reviewDeadline: now + 10_800,
        minPaid: 0,
      },
      { validAfter: 0, validBefore: now + 600 },
    );
    await north.relay(data);
    await north.uploadDocument(protocol);

    const seen = await until(() => south.task(taskId), (detail) => detail?.protocol.state === 'public');
    expect(seen).toMatchObject({ task: { verdict: 'listed', title: protocol.title }, protocol: { document: protocol } });
  });

  it('shows the relay wallets the server topped up, and takes their ETH back once the servers stop', async () => {
    await Promise.all(
      children.filter((child) => child.exitCode === null).map((child) => new Promise((resolve) => (child.once('exit', resolve), child.kill()))),
    );
    const env = { EFFECTORS_WALLET_KEY: walletKey, EFFECTORS_RELAY_WALLETS: '3' };
    const relayLines = (out: string) => out.split('\n').filter((line) => /^\s+[23]\s+0x[0-9a-f]{40}\s+ETH/.test(line));

    const shown = run('packages/server/src/wallet-cli.ts', ['show'], env);
    expect(shown.status).toBe(0);
    expect(relayLines(shown.out)).toHaveLength(2);
    expect(relayLines(shown.out).every((line) => !/ETH 0$/.test(line))).toBe(true);

    const collected = run('packages/server/src/wallet-cli.ts', ['collect'], { EFFECTORS_WALLET_KEY: walletKey });
    expect(collected.status).toBe(0);
    expect(collected.out).toMatch(/Sent [0-9.]+ ETH back to the server wallet/);
    const after = run('packages/server/src/wallet-cli.ts', ['show'], env);
    for (const line of relayLines(after.out)) expect(Number(/ETH ([0-9.e-]+)$/.exec(line)![1])).toBeLessThan(0.0001);
    expect(run('packages/server/src/wallet-cli.ts', ['collect'], { EFFECTORS_WALLET_KEY: walletKey }).out).toContain('hold nothing worth sending back');
  });
});
