// The registry contract on anvil. Servers call it from their own wallets.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { flagIdOf, registryAbi, registryCalls } from '@effectors/protocol';
import { accountOf, publicClientOf, sendCall, walletClientOf, type Sender } from '@effectors/protocol/node';
import { ANVIL_KEYS } from '@effectors/protocol/testing';
import { startWorld, stopWorld, type World } from './support.js';

let world: World;
let snapshot: Hex | null = null;
let one: Sender;
let two: Sender;

const sender = (index: number): Sender => {
  const account = accountOf(ANVIL_KEYS[index]!);
  return { account, wallet: walletClientOf(world.anvil.network, account), client: publicClientOf(world.anvil.network) };
};
const keyOf = (server: Sender) => server.account.address.toLowerCase();
const send = (server: Sender, call: { data: Hex }) => sendCall(server, world.market.registry, call.data);
const read = <T>(functionName: string, args: readonly unknown[] = []) =>
  world.anvil.client.readContract({ address: world.market.registry as Hex, abi: registryAbi, functionName, args } as never) as Promise<T>;
const TASK = '42'.repeat(32);

beforeAll(async () => {
  world = await startWorld();
  one = sender(2);
  two = sender(3);
});

afterAll(async () => {
  await stopWorld(world);
});

beforeEach(async () => {
  if (snapshot !== null) await world.anvil.revert(snapshot);
  snapshot = await world.anvil.snapshot();
});

it('remembers which escrow contract it belongs to, and where its events start', async () => {
  expect((await read<string>('escrow')).toLowerCase()).toBe(world.market.escrow);
  expect(Number(await read<bigint>('startBlock'))).toBeGreaterThan(0);
});

describe('announcing a server', () => {
  it('lists the server under the address of its wallet', async () => {
    await send(one, registryCalls.announce('https://one.example/'));

    expect(await read('urlOf', [keyOf(one)])).toBe('https://one.example/');
  });

  it('changes the URL when the same server announces again', async () => {
    await send(one, registryCalls.announce('https://one.example/'));
    await send(one, registryCalls.announce('https://one.example/v2/'));

    expect(await read('urlOf', [keyOf(one)])).toBe('https://one.example/v2/');
  });

  it('keeps servers apart', async () => {
    await send(one, registryCalls.announce('https://one.example/'));
    await send(two, registryCalls.announce('https://two.example/'));

    expect(await read('urlOf', [keyOf(one)])).toBe('https://one.example/');
    expect(await read('urlOf', [keyOf(two)])).toBe('https://two.example/');
  });

  it('refuses an empty URL and one longer than 200 bytes', async () => {
    await expect(send(one, registryCalls.announce(''))).rejects.toThrow('A server URL is 1 to 200 bytes');
    await expect(send(one, registryCalls.announce(`https://${'a'.repeat(200)}/`))).rejects.toThrow('A server URL is 1 to 200 bytes');
  });
});

describe('withdrawing a server', () => {
  it('removes it from the registry', async () => {
    await send(one, registryCalls.announce('https://one.example/'));
    await send(one, registryCalls.withdraw());

    expect(await read('urlOf', [keyOf(one)])).toBe('');
  });

  it('is refused for a server that is not there', async () => {
    await send(one, registryCalls.announce('https://one.example/'));

    await expect(send(two, registryCalls.withdraw())).rejects.toThrow('Server is not registered');
  });
});

describe('flagging a task', () => {
  beforeEach(async () => {
    await send(one, registryCalls.announce('https://one.example/'));
  });

  const flag = (server: Sender) => read<{ set: boolean; reason: number; noteHash: string }>('getFlag', [`0x${TASK}`, keyOf(server)]);

  it('records who flagged which task and why', async () => {
    await send(one, registryCalls.flagTask(TASK, 3, '77'.repeat(32)));

    expect(await flag(one)).toEqual({ set: true, reason: 3, noteHash: `0x${'77'.repeat(32)}` });
    expect(flagIdOf(TASK, keyOf(one))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('records a flag without a note as a zero hash', async () => {
    await send(one, registryCalls.flagTask(TASK, 6, null));

    expect((await flag(one)).noteHash).toBe(`0x${'0'.repeat(64)}`);
  });

  it('holds one flag per server and task, and the latest reason wins', async () => {
    await send(one, registryCalls.flagTask(TASK, 3, null));
    await send(one, registryCalls.flagTask(TASK, 5, null));

    expect((await flag(one)).reason).toBe(5);
  });

  it('is refused for a server that is not registered', async () => {
    await expect(send(two, registryCalls.flagTask(TASK, 3, null))).rejects.toThrow('Server is not registered');
  });

  it('can be taken back by the server that raised it, once', async () => {
    await send(one, registryCalls.flagTask(TASK, 3, null));
    await send(one, registryCalls.unflagTask(TASK));

    expect((await flag(one)).set).toBe(false);
    await expect(send(one, registryCalls.unflagTask(TASK))).rejects.toThrow('No flag from this server on the task');
  });
});
