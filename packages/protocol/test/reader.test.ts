import { describe, expect, it } from 'vitest';
import type { PublicClient } from 'viem';
import { MarketReader, narrowerLogSpan } from '../src/node/reader.js';

const BEYOND_HEAD = 'block range extends beyond current head block: requested 76040391, head 76040283';

describe('the span of a request for logs', () => {
  it('narrows to the limit an endpoint names, or by half', () => {
    expect(narrowerLogSpan(new Error('limited to a 200 block range'), 2_000)).toBe(200);
    expect(narrowerLogSpan(new Error('block range is too large'), 2_000)).toBe(1_000);
  });

  it('stays when the endpoint is behind the head', () => {
    expect(narrowerLogSpan(new Error(BEYOND_HEAD), 2_000)).toBeNull();
    expect(narrowerLogSpan(new Error('request failed', { cause: new Error(BEYOND_HEAD) }), 13)).toBeNull();
  });

  it('is as wide as before in the look after one that met an endpoint behind the head', async () => {
    let behind = true;
    const spans: number[] = [];
    const answer = async (from: bigint, to: bigint) => {
      spans.push(Number(to - from) + 1);
      if (behind) throw new Error(BEYOND_HEAD);
      return [];
    };
    const client = {
      getBlockNumber: async () => 5_000n,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ hash: `0x${blockNumber.toString(16)}`, timestamp: blockNumber }),
      request: async ({ params }: { params: [{ fromBlock: string; toBlock: string }] }) =>
        answer(BigInt(params[0].fromBlock), BigInt(params[0].toBlock)),
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => answer(fromBlock, toBlock),
    } as unknown as PublicClient;
    const reader = new MarketReader(client, { escrow: '0x01', registry: '0x02' }, 1, {
      chainId: 8453,
      confirmations: 2,
      logChunk: 2_000,
      file: null,
    });

    await expect(reader.sync()).rejects.toThrow('beyond current head');
    behind = false;
    spans.length = 0;
    await reader.sync();
    expect(spans).toEqual([2_000, 2_000, 998]);
    expect(reader.asOf.block).toBe(4_998);
  });
});
