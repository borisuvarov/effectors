// What every browser test of the site stands on: a local chain (anvil) with
// a market on it, a server, a customer and the site in Chrome.
//
// Both sides of the market are the real thing. The customer is the agent from
// packages/mcp with its own wallet. The executor is a person at the site: no
// wallet, no money, only the key the site makes in the browser. The server
// sends every call and pays its fee.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page, type Request } from 'playwright-core';
import { build, createServer, preview } from 'vite';
import { expect } from 'vitest';
import { Agent, AgentState, openWallet } from '@effectors/mcp';
import { ServerClient } from '@effectors/protocol';
import { TEST_JPEG, startAnvil, testPng, withPhoneMetadata, type Anvil } from '@effectors/protocol/testing';
import { configFromEnv, startServer, type RunningServer } from '@effectors/server';

const webRoot = path.resolve('packages/web');
/** `dev` serves the sources the way `npm run web:dev` does; the default tests the production build. */
/** A photo as a phone hands it over: with the place, the device and the owner in it. */
export const PHONE_PHOTO = withPhoneMetadata(TEST_JPEG);

/** Three photos of the work as a person picks them, the first straight from a phone. */
export const PHOTOS_TO_PICK = [
  { name: 'IMG_20261213_142233.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(PHONE_PHOTO) },
  { name: 'side.png', mimeType: 'image/png', buffer: Buffer.from(testPng(1)) },
  { name: 'top.png', mimeType: 'image/png', buffer: Buffer.from(testPng(2)) },
];

export const MODE = process.env['EFFECTORS_E2E_MODE'] === 'dev' ? 'dev' : 'preview';
/** A folder to put screenshots of the pages in, if set. */
const SHOTS = process.env['EFFECTORS_E2E_SHOTS'];

const CALL_TIMEOUT = 60_000;

/** Reads every second until `done` is satisfied; gives up with the last value after `seconds`. */
export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, seconds = 60): Promise<T> {
  let value = await read();
  for (let waited = 0; waited < seconds && !done(value); waited++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    value = await read();
  }
  return value;
}

/** One person at the site: a browser tab with storage of its own. */
export type Visitor = {
  page: Page;
  /** Every request the tab made. */
  requests: Request[];
  /** Errors nothing on the page caught. */
  pageErrors: string[];
  /** The calls the page asked the server to send. */
  relayed(): string[];
  /** The failures the page is showing. */
  errorsShown(): Promise<string[]>;
  /** Waits until the page says where the person stands with the task; a failure shown on the page ends the wait. */
  waitForStage(expected: string): Promise<void>;
  shot(name: string): Promise<void>;
};

export type Stage = {
  anvil: Anvil;
  server: RunningServer;
  api: ServerClient;
  customer: Agent;
  /** Where the site is served. */
  url: string;
  /** The executor. */
  executor: Visitor;
  /** Somebody else in a browser of their own. */
  newVisitor(): Promise<Visitor>;
  /** The USDC an address holds, in units. */
  usdcOf(address: string): Promise<bigint>;
  close(): Promise<void>;
};

/**
 * Starts a chain, a server and the site, gives the customer 100 test USDC
 * and opens Chrome. `attachments` are files put in the customer's
 * attachments folder.
 */
export async function openStage(attachments: Record<string, Uint8Array> = {}): Promise<Stage> {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'effectors-e2e-'));
  const agentDir = mkdtempSync(path.join(tmpdir(), 'effectors-e2e-agent-'));
  const closing: (() => Promise<unknown> | void)[] = [() => [dataDir, agentDir].forEach((dir) => rmSync(dir, { recursive: true, force: true }))];
  const close = async () => {
    for (const step of closing.reverse()) await step();
    closing.length = 0;
  };

  try {
    // The chain keeps the time of this computer, as the server does.
    const anvil = await startAnvil();
    closing.push(() => anvil.stop());

    // With no registry given on the local network, the server deploys a market of its own.
    const server = await startServer({
      config: configFromEnv({
        EFFECTORS_RPC_URL: anvil.network.rpc,
        EFFECTORS_DATA_DIR: dataDir,
        EFFECTORS_PORT: '0',
        // Nothing the site does may wait for a scheduled look at the chain: the
        // server looks after each call it sends, and on a public network the
        // scheduled looks are minutes apart.
        EFFECTORS_POLL_SECONDS: '3600',
        EFFECTORS_RELAY_BURST: '50',
      }),
      log: (line) => console.log(`[server] ${line}`),
    });
    closing.push(() => server.close());
    const api = new ServerClient(`http://127.0.0.1:${server.port}`);

    // The customer: an agent with a wallet of its own, funded by the server's faucet.
    const state = new AgentState(agentDir);
    for (const [name, bytes] of Object.entries(attachments)) writeFileSync(path.join(state.attachmentsDir, name), bytes);
    const customerWallet = await openWallet(anvil.network, state.walletKey(), server.market.registry);
    const customer = new Agent({ server: api, wallet: async () => customerWallet, state, downloadsDir: path.join(agentDir, 'downloads') });
    await customer.testUsdc();
    const funded = await customer.status();
    if (funded.wallet.usdc !== '100') throw new Error(`The customer's wallet holds ${funded.wallet.usdc} USDC, not 100`);

    // The site forwards /api to the server on this port.
    process.env['EFFECTORS_PORT'] = String(server.port);
    const configFile = path.join(webRoot, 'vite.config.ts');
    let url: string;
    if (MODE === 'dev') {
      const dev = await createServer({ root: webRoot, configFile, logLevel: 'warn', server: { port: 0 } });
      await dev.listen();
      closing.push(() => dev.close());
      url = dev.resolvedUrls!.local[0]!;
    } else {
      await build({ root: webRoot, configFile, logLevel: 'warn' });
      const served = await preview({ root: webRoot, configFile, logLevel: 'warn', preview: { port: 0 } });
      closing.push(() => served.close());
      url = served.resolvedUrls!.local[0]!;
    }

    const browser: Browser = await chromium.launch({ channel: 'chrome', headless: true });
    closing.push(() => browser.close());
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });

    const visit = async (): Promise<Visitor> => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
      const page = await context.newPage();
      const requests: Request[] = [];
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => {
        pageErrors.push(error.message);
        console.log(`[page error] ${error.stack ?? error.message}`);
      });
      page.on('crash', () => console.log('[page] the tab crashed'));
      page.on('console', (message) => {
        if (message.type() === 'error') console.log(`[page console] ${message.text()}`);
      });
      page.on('request', (request) => requests.push(request));

      const errorsShown = () => page.locator('[data-testid="notice"][data-kind="error"]').allInnerTexts();
      return {
        page,
        requests,
        pageErrors,
        relayed: () =>
          requests
            .filter((request) => request.method() === 'POST' && request.url().endsWith('/api/relay'))
            .map((request) => (JSON.parse(request.postData() ?? '{}') as { data: string }).data),
        errorsShown,
        waitForStage: async (expected) => {
          await expect
            .poll(
              async () => {
                const errors = await errorsShown();
                return errors.length > 0 ? `failed: ${errors.join(' | ')}` : await page.getByTestId('stage').getAttribute('data-stage');
              },
              { timeout: CALL_TIMEOUT, interval: 500 },
            )
            .toBe(expected);
        },
        shot: async (name) => {
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
        },
      };
    };

    const token = server.market.token.address;
    const usdcOf = async (address: string) =>
      anvil.client.readContract({
        address: token as `0x${string}`,
        abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }],
        functionName: 'balanceOf',
        args: [address as `0x${string}`],
      });

    return { anvil, server, api, customer, url, executor: await visit(), newVisitor: visit, usdcOf, close };
  } catch (error) {
    await close();
    throw error;
  }
}
