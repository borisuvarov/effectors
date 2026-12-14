// Starts an effectors server: opens the store and the wallet, joins a market,
// and listens.

import { existsSync, mkdirSync, renameSync, statfsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { MarketInfo } from '@effectors/protocol';
import { App } from './app.js';
import { BlobStore } from './blobs.js';
import { EvmChain, type Chain } from './chain.js';
import type { ServerConfig } from './config.js';
import { serve } from './http.js';
import { Library } from './library.js';
import { Store } from './store.js';

export type RunningServer = {
  port: number;
  network: string;
  market: MarketInfo;
  serverKey: string;
  app: App;
  close(): Promise<void>;
};

export type StartOptions = {
  config: ServerConfig;
  /** The chain to follow. Left out, the server opens its wallet on the configured network. */
  chain?: Chain;
  /** The clock, in seconds since the Unix epoch. Left out, the system clock. */
  now?: () => number;
  log?: (line: string) => void;
};

/**
 * Opens the database of a data folder for the market the server is about to
 * serve. A data folder belongs to one market: its copy of the contracts and
 * its verdicts mean nothing in another.
 */
function openStore(config: ServerConfig, chain: Chain, log: (line: string) => void): Store {
  const { marketId } = chain;
  const file = path.join(config.dataDir, 'server.sqlite');
  let store = new Store(file);
  try {
    const known = store.meta('market');
    if (known !== null && known !== marketId) {
      // A market the server deployed for itself on the local network is gone
      // when that network is started again or the contracts are recompiled,
      // and nothing can be done with what was stored for it. Everywhere else
      // a folder of another market is a mistake to be put right by a person.
      if (chain.network !== 'local' || config.registryAddress !== null) {
        throw new Error(`The data folder ${config.dataDir} belongs to another market (${known}). Use another folder`);
      }
      store.close();
      const aside = path.join(config.dataDir, `market-${known.split(':')[1]?.slice(0, 10) ?? 'old'}-${Date.now()}`);
      mkdirSync(aside);
      for (const name of ['server.sqlite', 'server.sqlite-wal', 'server.sqlite-shm', 'files']) {
        if (existsSync(path.join(config.dataDir, name))) renameSync(path.join(config.dataDir, name), path.join(aside, name));
      }
      log(`the data folder held a local market that is gone (${known}); what was stored for it is now in ${aside}`);
      store = new Store(file);
    }
    store.setMeta('market', marketId);
    return store;
  } catch (error) {
    store.close();
    throw error;
  }
}

export async function startServer(options: StartOptions): Promise<RunningServer> {
  const { config } = options;
  const log = options.log ?? ((line: string) => console.log(`[server] ${line}`));
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  mkdirSync(config.dataDir, { recursive: true });

  const chain =
    options.chain ??
    (await EvmChain.open({
      network: config.network,
      walletKey: config.walletKey,
      relayWallets: config.relayWallets,
      registryAddress: config.registryAddress,
      dataDir: config.dataDir,
      maxWaiting: config.limits.maxWaiting,
      trustedServers: config.trustedServers,
      log,
    }));

  let store: Store;
  try {
    store = openStore(config, chain, log);
  } catch (error) {
    if (!options.chain) await chain.close();
    throw error;
  }
  let app: App;
  try {

    // The server acts on its own flags and on those of the servers its operator trusts.
    const { minFreeBytes } = config.limits;
    const freeBytes = () => {
      const disk = statfsSync(config.dataDir);
      return Number(disk.bavail) * Number(disk.bsize);
    };
    const blobs = new BlobStore(path.join(config.dataDir, 'files'), () => freeBytes() >= minFreeBytes);
    const library = new Library(store, blobs, {
      now,
      clockMargin: config.clockMargin,
      maxFileBytes: config.limits.maxFileBytes,
      maxDocumentFilesBytes: config.limits.maxDocumentFilesBytes,
      policy: config.policy,
      trusted: new Set([chain.serverKey, ...config.trustedServers]),
      freeBytes,
      minFreeBytes,
      log,
    });
    app = new App({ config, chain, store, library, now, log });

    // Once with what the last run knew, before reading the chain, and once
    // with what the registry says now. Nothing is sent before both: a
    // server that stays down must not use its wallet's nonces.
    await app.refuseTwin();
    await app.refresh();
    await app.refuseTwin();
    await chain.prepare();
    // The listing policy or the trusted servers may have changed since the last run.
    library.rejudgeAll();
    await app.announce();
    app.startPayouts();
  } catch (error) {
    store.close();
    if (!options.chain) await chain.close();
    throw error;
  }

  const server = createServer(
    serve({
      routes: app.routes(),
      siteDir: config.siteDir,
      trustProxy: config.trustProxy,
      onError: (where, error) => log(`${where} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`),
    }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  log(`serving ${chain.network}, registry ${chain.market.registry}, as server ${app.serverKey}`);
  log(`listening on http://${config.host}:${port}`);

  // Two loops, each one round at a time: following the chain, and asking
  // other servers for what is missing. A server that answers slowly holds up
  // only the second.
  let stopped = false;
  let closing: Promise<void> | undefined;
  const timers = new Set<NodeJS.Timeout>();
  const rounds: Promise<void>[] = [];
  const loop = (what: string, everySeconds: number, work: () => Promise<unknown>): void => {
    let round: Promise<void> = Promise.resolve();
    const index = rounds.push(round) - 1;
    const schedule = () => {
      if (stopped) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        round = work()
          .then(() => undefined)
          .catch((error: unknown) => log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`))
          .finally(schedule);
        rounds[index] = round;
      }, everySeconds * 1000);
      timers.add(timer);
    };
    schedule();
  };
  loop('following the chain', config.pollSeconds, async () => {
    try {
      await app.refresh();
    } finally {
      app.sweep();
    }
  });
  // Other servers cost no requests to the chain endpoint, so they are asked
  // at least every half a minute, however seldom the chain is looked at.
  loop('asking other servers', Math.min(config.pollSeconds, 30), () => app.fetchMissing());
  // Payouts whose review ended by the clock; one for a task the copy shows closed goes out right after the look.
  loop('sending payouts', Math.min(config.pollSeconds, 30), () => app.sendPayouts());

  return {
    port,
    network: chain.network,
    market: chain.market,
    serverKey: app.serverKey,
    app,
    close: () => {
      // Closing twice is harmless: the second call waits for the first.
      closing ??= (async () => {
        stopped = true;
        for (const timer of timers) clearTimeout(timer);
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        await app.stopPayouts();
        await Promise.all(rounds);
        if (!options.chain) await chain.close();
        store.close();
      })();
      return closing;
    },
  };
}
