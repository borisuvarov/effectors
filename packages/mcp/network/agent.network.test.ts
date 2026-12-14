// A customer agent as an AI application runs it: a separate process speaking
// MCP over stdio, with its own wallet key and its own reading of the chain.
// The test plays the AI on one side and an executor on the other. Neither the
// agent nor the executor holds ETH: the server sends their calls.
//
// The test starts its own local chain (anvil from Foundry).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PHOTO_FILE_ID, ServerClient, escrowActions, hashDocument, keyOf, sha256Hex, utf8, type ProtocolDocument, type ResultManifest } from '@effectors/protocol';
import { newKey, startAnvil, testPng, type Anvil } from '@effectors/protocol/testing';
import { configFromEnv, startServer, type RunningServer } from '@effectors/server';

const LOG = utf8('t_s,v_mV\n0,3210\n86400,2840\n');

const protocol: ProtocolDocument = {
  schema: 'effectors.protocol/1',
  title: 'Discharge curve of a CR2032 cell under a 1 kΩ load',
  category: 'physical-measurement',
  objective: 'Measure how the voltage of a fresh CR2032 cell falls over 24 hours under a constant 1 kΩ load.',
  equipment: [{ name: 'Multimeter or data logger' }],
  materials: [{ name: 'CR2032 cell', quantity: '1' }],
  steps: [{ text: 'Connect the cell to the resistor and log the voltage every 60 s for 24 hours.' }],
  measurements: [{ id: 'v-end', name: 'Voltage after 24 hours', unit: 'V' }],
  resultFiles: [{ id: 'log', description: 'Voltage log', format: 'CSV with columns t_s, v_mV', required: true }],
  acceptance: ['The log covers 24 hours with no gap longer than 5 minutes.'],
  safety: { hazards: [], precautions: ['Do not short the cell.'] },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a customer agent over MCP on a local chain', () => {
  let anvil: Anvil;
  let dataDir: string;
  let agentDir: string;
  let server: RunningServer;
  let api: ServerClient;
  let agent: Client;
  let taskId: string;
  const executor = newKey().account;
  const executorId = keyOf(executor);
  const payout = newKey().address;

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await agent.callTool({ name, arguments: args }, { timeout: 10 * 60_000 });
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    if (result.isError) throw new Error(`${name}: ${text}`);
    return JSON.parse(text) as Record<string, any>;
  };

  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean, seconds = 90): Promise<T> => {
    let value = await read();
    for (let i = 0; i < seconds && !done(value); i++) {
      await sleep(1_000);
      value = await read();
    }
    return value;
  };

  // The executor signs; the server sends the call and pays its fee.
  const asExecutor = async (sign: (market: typeof server.market) => Promise<string>) => {
    await api.relay(await sign(server.market));
  };
  const usdcOf = (address: string) =>
    anvil.client.readContract({
      address: server.market.token.address as `0x${string}`,
      abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }],
      functionName: 'balanceOf',
      args: [address as `0x${string}`],
    });

  beforeAll(async () => {
    anvil = await startAnvil();
    dataDir = mkdtempSync(path.join(tmpdir(), 'effectors-agent-network-server-'));
    agentDir = mkdtempSync(path.join(tmpdir(), 'effectors-agent-network-agent-'));
    server = await startServer({
      config: configFromEnv({
        EFFECTORS_RPC_URL: anvil.network.rpc,
        EFFECTORS_DATA_DIR: dataDir,
        EFFECTORS_PORT: '0',
        EFFECTORS_POLL_SECONDS: '2',
        EFFECTORS_CLOCK_MARGIN: '0',
        EFFECTORS_RELAY_BURST: '50',
      }),
      log: (line) => console.log(`[server] ${line}`),
    });
    api = new ServerClient(`http://127.0.0.1:${server.port}`);

    agent = new Client({ name: 'network-test', version: '0.0.0' });
    await agent.connect(
      new StdioClientTransport({
        command: path.resolve('node_modules/.bin/tsx'),
        args: [path.resolve('packages/mcp/src/main.ts')],
        env: {
          ...(process.env as Record<string, string>),
          EFFECTORS_SERVER_URL: `http://127.0.0.1:${server.port}`,
          EFFECTORS_RPC_URL: anvil.network.rpc,
          EFFECTORS_AGENT_DIR: agentDir,
        },
        // An unwritable folder: the agent must not depend on where it is started.
        cwd: '/',
        stderr: 'inherit',
      }),
    );
  });

  afterAll(async () => {
    await agent?.close();
    await server?.close();
    await anvil?.stop();
    for (const dir of [dataDir, agentDir]) if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('opens its own wallet and gets test USDC', async () => {
    const before = await call('market_status');
    expect(before).toMatchObject({
      network: 'local',
      market: { escrow: server.market.escrow, registry: server.market.registry },
      wallet: { usdc: '0' },
    });

    await call('get_test_usdc');

    expect((await call('market_status'))['wallet'].usdc).toBe('100');
  });

  it('posts a task: the reward is locked, the server lists the task', async () => {
    const posted = await call('post_task', {
      protocol,
      rewardUsdc: '5',
      slots: 2,
      claimHours: 1,
      workHours: 1,
      reviewHours: 1,
    });
    taskId = posted['taskId'];

    expect(posted).toMatchObject({ lockedUsdc: '10', server: { verdict: 'listed' } });
    expect((await api.tasks({ open: true })).tasks).toMatchObject([{ id: taskId, title: protocol.title }]);
  });

  it('reads what an executor hands in, checked against the chain, and downloads the data', async () => {
    const logHash = await sha256Hex(LOG);
    const photos = await Promise.all(
      [1, 2, 3].map(async (seed) => {
        const bytes = testPng(seed);
        return { bytes, entry: { name: `side-${seed}.png`, sha256: await sha256Hex(bytes), size: bytes.length, mediaType: 'image/png', answers: PHOTO_FILE_ID } };
      }),
    );
    const manifest: ResultManifest = {
      schema: 'effectors.result/1',
      taskId,
      executor: executorId,
      summary: 'Logged for 24 h 10 min at 21 °C.',
      deviations: [],
      measurements: [{ id: 'v-end', value: 2.84, unit: 'V' }],
      files: [{ name: 'log.csv', sha256: logHash, size: LOG.length, mediaType: 'text/csv', answers: 'log' }, ...photos.map((photo) => photo.entry)],
    };
    const resultHash = await hashDocument(manifest);
    await asExecutor((market) => escrowActions.claimSlot(executor, market, taskId));
    await asExecutor((market) => escrowActions.submitResult(executor, market, taskId, resultHash));
    await api.uploadDocument(manifest);
    await api.upload(logHash, LOG);
    for (const photo of photos) await api.upload(photo.entry.sha256, photo.bytes);

    // One slot is still free, so the result is sealed: the agent sees that it exists and no more.
    const sealed = await call('get_task', { taskId });
    expect(sealed['results']).toMatchObject([{ executor: executorId, status: 'submitted' }]);
    expect(sealed['results'][0].manifest.unavailable).toMatch(/sealed/);

    // Ending review opens the results and makes them payable: those handed in when the agent looked.
    expect(sealed['submitted']).toBe(1);
    await call('accept_results', { taskId, resultsSeen: sealed['submitted'] });
    const open = await until(
      () => call('get_task', { taskId }),
      (report) => report['results'][0].manifest.summary !== undefined,
    );
    expect(open['results'][0]).toMatchObject({
      manifest,
      problems: [],
      files: [{ name: 'log.csv', onServer: true }, ...photos.map((photo) => ({ name: photo.entry.name, onServer: true }))],
    });

    const saved = await call('download_result_file', { taskId, sha256: logHash });
    expect(new Uint8Array(readFileSync(saved['path']))).toEqual(LOG);
    expect(saved['path'].startsWith(agentDir)).toBe(true);
  });

  it('gets back the reward for the slot nobody took, while the executor is paid', async () => {
    await asExecutor((market) => escrowActions.collectPayout(executor, market, taskId, payout));

    const refund = await call('refund_task', { taskId });

    expect(refund).toMatchObject({ refundedUsdc: '5' });
    expect((await call('market_status'))['wallet'].usdc).toBe('95');
    expect(await usdcOf(payout)).toBe(5_000_000n);
  });
});
