// The agent's wallet and its own reading of the chain. The key signs on the
// agent's machine and never leaves it; the chain is read through an endpoint
// the agent's operator chooses, not through the effectors server.
//
// The agent reads only what it names: a task by its id, a slot by its task
// and its executor. Each is one call to the contract, however long the agent
// has been away, where following the market's events would take a request
// for every few hundred blocks since it last looked.

import { encodeFunctionData, type Hex } from 'viem';
import type { MarketInfo } from '@effectors/protocol';
import {
  accountOf,
  assertSameBuild,
  inspectMarket,
  marketInfo,
  publicClientOf,
  readPaidResults,
  readServerUrl,
  readSlot,
  readTask,
  sendCall,
  tokenAbi,
  walletClientOf,
  type NetworkConfig,
  type PrivateKey,
} from '@effectors/protocol/node';
import type { AgentWallet } from './agent.js';

export type OpenWallet = AgentWallet & { stop(): Promise<void> };

/**
 * Opens the wallet for the market whose registry is at `registry`.
 *
 * The wallet signs USDC over to the market's escrow, so before anything else
 * it checks that the market runs the code this program was built with and,
 * on a public network, pays in that network's USDC.
 */
export async function openWallet(network: NetworkConfig, key: PrivateKey, registry: string): Promise<OpenWallet> {
  const account = accountOf(key);
  const client = publicClientOf(network);
  const chainId = await client.getChainId();
  if (chainId !== network.chainId) throw new Error(`The endpoint ${network.rpc} serves chain ${chainId}, not ${network.name}`);
  const report = await inspectMarket(client, registry);
  assertSameBuild(report);
  if (network.usdc !== null && report.token.address !== network.usdc) {
    throw new Error(`The market at ${registry} pays in ${report.token.address}, which is not the USDC of ${network.name}`);
  }
  const market: MarketInfo = await marketInfo(client, registry);
  // The wallet sends a transaction of its own only to give a server ETH or USDC; everything else a server sends for it.
  const sender = { account, client, wallet: walletClientOf(network, account) };
  return {
    address: account.address.toLowerCase(),
    signer: account,
    market,
    usdcBalance: () =>
      client.readContract({ address: market.token.address as Hex, abi: tokenAbi, functionName: 'balanceOf', args: [account.address] }),
    ethBalance: () => client.getBalance({ address: account.address }),
    task: (taskId, atBlock) => readTask(client, market.escrow, taskId, atBlock),
    head: async () => {
      const block = await client.getBlock({ blockTag: 'latest' });
      return { block: block.number, time: Number(block.timestamp) };
    },
    slot: (taskId, executor) => readSlot(client, market.escrow, taskId, executor),
    paidResults: (executor) => readPaidResults(client, market.escrow, executor),
    serverUrl: (key) => readServerUrl(client, market.registry, key),
    transfer: async (to, asset, amount) => {
      const sent =
        asset === 'eth'
          ? await sendCall(sender, to, '0x', { value: amount })
          : await sendCall(
              sender,
              market.token.address,
              encodeFunctionData({ abi: tokenAbi, functionName: 'transfer', args: [to as Hex, amount] }),
            );
      return sent.hash;
    },
    applied: async (txHash, data) => {
      const receipt = await client.waitForTransactionReceipt({ hash: txHash as Hex });
      // The hash is the server's word: the transaction has to be the very call this wallet signed, sent to the escrow.
      const sent = await client.getTransaction({ hash: receipt.transactionHash });
      if (sent.to?.toLowerCase() !== market.escrow.toLowerCase() || sent.input.toLowerCase() !== data.toLowerCase()) {
        throw new Error(`The server named the transaction ${txHash}, which is not the call this wallet signed`);
      }
      if (receipt.status !== 'success') throw new Error(`The chain reverted ${txHash}`);
    },
    stop: async () => {},
  };
}
