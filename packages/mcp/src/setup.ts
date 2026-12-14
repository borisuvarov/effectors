// Putting an agent together from environment variables, the same way for the
// MCP server and for the command line.
//
//   EFFECTORS_SERVER_URL   the effectors server to work through (default http://localhost:3001)
//   EFFECTORS_AGENT_DIR    where the wallet key, task notes, attachments and downloads live (default ~/.effectors/agent)
//   EFFECTORS_WALLET_KEY   the wallet key, if it is kept outside that folder
//   EFFECTORS_NETWORK      local (default), base-sepolia or base
//   EFFECTORS_RPC_URL      the endpoint the agent reads the chain through, instead of the network's public one
//   EFFECTORS_REGISTRY     the market to work on. Required on base-sepolia and base: the wallet signs USDC over to
//                          the market, so it must not take a server's word for which market that is. On the local
//                          network it may be left out, and the server's market is used.

import os from 'node:os';
import path from 'node:path';
import { ServerClient, isAddress, normalAddress } from '@effectors/protocol';
import { ConfigError, NETWORKS, networkFromEnv, type Env } from '@effectors/protocol/node';
import { Agent } from './agent.js';
import { AgentState } from './state.js';
import { openWallet, type OpenWallet } from './wallet.js';

export type Setup = {
  agent: Agent;
  /** Starts opening the wallet now instead of on first use. */
  warmUp(): Promise<void>;
  /** Stops the wallet, if it was opened. */
  stop(): Promise<void>;
};

/** Throws `ConfigError` when the environment does not describe a network. */
export function setUp(env: Env = process.env): Setup {
  const network = networkFromEnv(env);
  const pinned = env['EFFECTORS_REGISTRY'] ? normalAddress(env['EFFECTORS_REGISTRY']) : null;
  if (env['EFFECTORS_REGISTRY'] && pinned === null) throw new ConfigError('EFFECTORS_REGISTRY must be a contract address: 0x and 40 hex characters');
  if (pinned === null && network.name !== 'local') {
    throw new ConfigError(
      `EFFECTORS_REGISTRY is required on ${network.name}. The agent signs USDC over to the market it works on, so it has to know that market itself rather than take a server's word for it`,
    );
  }
  const dir = path.resolve(env['EFFECTORS_AGENT_DIR'] || path.join(os.homedir(), '.effectors', 'agent'));
  const state = new AgentState(dir);
  const server = new ServerClient(env['EFFECTORS_SERVER_URL'] || 'http://localhost:3001');

  // Opening checks the market's code on the chain, so everything that needs
  // the wallet waits for the same opening. A failed opening is tried again
  // on the next call.
  let opening: Promise<OpenWallet> | undefined;
  const wallet = (): Promise<OpenWallet> => {
    opening ??= (async () => {
      const info = await server.info();
      // What the server names is repeated only when it is a network this program knows, or an address.
      if (info.network !== network.name) {
        const theirs = NETWORKS.some((known) => known.name === info.network) ? info.network : 'a network this agent does not know';
        throw new Error(`The server works on ${theirs}, this agent is set up for ${network.name}`);
      }
      if (!isAddress(info.market.registry)) throw new Error('The server does not name its market by an address');
      if (pinned !== null && info.market.registry !== pinned) {
        throw new Error(`The server serves the market at ${info.market.registry}, this agent is set up for ${pinned}`);
      }
      return openWallet(network, state.walletKey(env['EFFECTORS_WALLET_KEY']), pinned ?? info.market.registry);
    })();
    opening.catch(() => {
      opening = undefined;
    });
    return opening;
  };

  return {
    agent: new Agent({ server, wallet, state, downloadsDir: path.join(dir, 'downloads') }),
    warmUp: async () => {
      await wallet();
    },
    stop: async () => {
      const open = await opening?.catch(() => undefined);
      await open?.stop();
    },
  };
}
