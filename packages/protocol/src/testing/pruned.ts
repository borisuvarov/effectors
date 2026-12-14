// An endpoint in front of a test chain that keeps no history older than a
// given block, as free plans of providers do: Chainstack's keeps the last
// hundred blocks or so, PublicNode's about a year. For tests only.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NetworkConfig } from '../node/network.js';

export type PrunedEndpoint = {
  /** The network as a client of this endpoint sees it. */
  network: NetworkConfig;
  /** What the endpoint refused, as `method block`, in the order asked. */
  refused: string[];
  /** Every block asked for by number, in the order asked. */
  blocksAsked: bigint[];
  close(): Promise<void>;
};

type Call = { id: number; method: string; params?: unknown[] };

/** The block a call reaches back to, when it names one by number. */
function blockOf(call: Call): bigint | null {
  const first = call.params?.[0];
  if (call.method === 'eth_getBlockByNumber' && typeof first === 'string' && first.startsWith('0x')) return BigInt(first);
  if (call.method === 'eth_getLogs' && typeof first === 'object' && first !== null) {
    const from = (first as { fromBlock?: unknown }).fromBlock;
    if (typeof from === 'string' && from.startsWith('0x')) return BigInt(from);
  }
  return null;
}

/**
 * Passes every call on to `network`'s endpoint, except one that asks for a
 * block, or logs from a block, older than `oldest()`: that is answered as
 * Chainstack answers it, with HTTP 403 and an error that names no limit.
 */
export async function prunedEndpoint(network: NetworkConfig, oldest: () => bigint): Promise<PrunedEndpoint> {
  const refused: string[] = [];
  const blocksAsked: bigint[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const call = JSON.parse(body) as Call;
    const block = blockOf(call);
    if (call.method === 'eth_getBlockByNumber' && block !== null) blocksAsked.push(block);
    if (block !== null && block < oldest()) {
      refused.push(`${call.method} ${block}`);
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: call.id,
          error: { code: -32002, message: 'Archive, Debug and Trace requests are not available on your current plan.' },
        }),
      );
      return;
    }
    const answer = await fetch(network.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    response.writeHead(answer.status, { 'content-type': 'application/json' });
    response.end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    network: { ...network, rpc: `http://127.0.0.1:${port}` },
    refused,
    blocksAsked,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
