import { describe, expect, it } from 'vitest';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { terminalJson, visible, visibleLine } from '../src/node/terminal.js';
import {
  CATEGORIES,
  ESCROW_TYPES,
  FLAG_REASONS,
  RETIRED_FLAG_CODES,
  categoryByCode,
  categoryById,
  escrowActions,
  escrowDomain,
  formatUsdc,
  fromHex,
  hashOrNull,
  isAddress,
  isHash,
  keyOf,
  normalAddress,
  parseUsdc,
  readAddress,
  readEscrowCall,
  registryCalls,
  resultsRevealed,
  serverBaseUrl,
  sha256Hex,
  slotIdOf,
  taskIdOf,
  taskPhase,
  toHex,
  utf8,
  type MarketInfo,
  type TaskParams,
  type TaskRecord,
} from '../src/index.js';

describe('text on its way to a terminal', () => {
  const sample = `a\u001b[2K b\u009b8m c\u0007 d\u007f e\u202e f\u200b g\u2028 h`;

  it('shows control, invisible and direction-changing characters as their codes and keeps line breaks', () => {
    expect(visible(`\u001b[1Acode: the same\nnext`)).toBe('<U+001B>[1Acode: the same\nnext');
    expect(visible(sample)).toBe('a<U+001B>[2K b<U+009B>8m c<U+0007> d<U+007F> e<U+202E> f<U+200B> g<U+2028> h');
  });

  it('shows a line break as its code in a value that should be one line', () => {
    expect(visibleLine('USDC\n            code: the same as in this build')).toBe('USDC<U+000A>            code: the same as in this build');
  });

  it('writes them as escapes in JSON, which still reads back as the same value', () => {
    const value = { summary: sample, files: [{ description: `x\u009b8m`, mediaType: `y\u009b0m` }] };
    const json = terminalJson(value);
    expect(json).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/);
    expect(JSON.parse(json)).toEqual(value);
  });
});

describe('bytes', () => {
  it('turns bytes into lowercase hex and back', () => {
    const bytes = new Uint8Array([0, 1, 0xab, 0xff]);

    expect(toHex(bytes)).toBe('0001abff');
    expect(fromHex('0001abff')).toEqual(bytes);
  });

  it('refuses hex that is not lowercase, even-length hex', () => {
    expect(() => fromHex('ABCD')).toThrow();
    expect(() => fromHex('abc')).toThrow();
    expect(() => fromHex('zz')).toThrow();
  });

  it('hashes with SHA-256', async () => {
    expect(await sha256Hex(utf8('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('tells a 32-byte hex value from anything else, and zero from a hash', () => {
    expect(isHash('a'.repeat(64))).toBe(true);
    expect(isHash('a'.repeat(63))).toBe(false);
    expect(isHash('A'.repeat(64))).toBe(false);
    expect(isHash(7)).toBe(false);
    expect(hashOrNull(`0x${'0'.repeat(64)}`)).toBeNull();
    expect(hashOrNull(`0x${'AB'.repeat(32)}`)).toBe('ab'.repeat(32));
  });

  it('writes keys as lowercase addresses', () => {
    expect(isAddress(`0x${'a'.repeat(40)}`)).toBe(true);
    expect(isAddress(`0x${'A'.repeat(40)}`)).toBe(false);
    expect(isAddress('a'.repeat(40))).toBe(false);
    expect(normalAddress(' 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 ')).toBe('0x70997970c51812dc3a010c7d01b50e0d17dc79c8');
    expect(normalAddress('0x7099')).toBeNull();
  });

  it('catches a typing mistake in an address that carries its checksum', () => {
    const typed = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

    expect(readAddress(` ${typed} `)).toEqual({ address: typed.toLowerCase() });
    // One character changed: the capitals no longer fit.
    expect(readAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C9')).toEqual({ problem: 'checksum' });
    // All in one case there is no checksum to check.
    expect(readAddress(typed.toLowerCase())).toEqual({ address: typed.toLowerCase() });
    expect(readAddress(`0x${typed.slice(2).toUpperCase()}`)).toEqual({ address: typed.toLowerCase() });
    expect(readAddress('0x7099')).toEqual({ problem: 'not-an-address' });
  });
});

describe('money', () => {
  it('writes USDC units as USDC and reads them back', () => {
    expect(formatUsdc(5_000_000n)).toBe('5');
    expect(formatUsdc(250_000n)).toBe('0.25');
    expect(formatUsdc(1n)).toBe('0.000001');
    expect(parseUsdc('5')).toBe(5_000_000n);
    expect(parseUsdc(' 0.25 ')).toBe(250_000n);
  });

  it('refuses text that is not an amount', () => {
    expect(parseUsdc('')).toBeNull();
    expect(parseUsdc('-1')).toBeNull();
    expect(parseUsdc('1.0000001')).toBeNull();
    expect(parseUsdc('1e3')).toBeNull();
  });
});

describe('categories and flag reasons', () => {
  it('gives every category and reason its own code and id', () => {
    for (const list of [CATEGORIES, FLAG_REASONS]) {
      expect(new Set(list.map((item) => item.code)).size).toBe(list.length);
      expect(new Set(list.map((item) => item.id)).size).toBe(list.length);
      expect(list.every((item) => item.code >= 1 && item.code <= 255)).toBe(true);
    }
  });

  it('never gives a retired flag code to a new reason', () => {
    const codes = new Set<number>(FLAG_REASONS.map((reason) => reason.code));
    expect(RETIRED_FLAG_CODES.filter((code) => codes.has(code))).toEqual([]);
  });

  it('finds a category by code and by id', () => {
    expect(categoryByCode(3)?.id).toBe('electronics');
    expect(categoryById('electronics')?.code).toBe(3);
    expect(categoryByCode(9)?.id).toBe('astronomy');
    expect(categoryByCode(99)).toBeUndefined();
  });
});

describe('server URLs from the registry', () => {
  it('accepts a plain base URL and gives it a trailing slash', () => {
    expect(serverBaseUrl('https://example.org')?.href).toBe('https://example.org/');
    expect(serverBaseUrl('http://example.org/effectors')?.href).toBe('http://example.org/effectors/');
  });

  it('refuses anything that is not one', () => {
    for (const bad of ['', 'not a url', 'ftp://example.org/', 'https://user:pw@example.org/', 'https://example.org/?q=1', 'https://example.org/#x', `https://${'a'.repeat(200)}.org/`]) {
      expect(serverBaseUrl(bad)).toBeNull();
    }
  });
});

describe('signed calls', () => {
  const market: MarketInfo = {
    chainId: 84532,
    escrow: '0x1111111111111111111111111111111111111111',
    registry: '0x2222222222222222222222222222222222222222',
    token: { address: '0x3333333333333333333333333333333333333333', name: 'USDC', version: '2', symbol: 'USDC', decimals: 6 },
  };
  const key = privateKeyToAccount(generatePrivateKey());
  const params: TaskParams = {
    salt: '01'.repeat(32),
    protocolHash: '02'.repeat(32),
    category: 1,
    reward: 5_000_000n,
    slots: 2,
    claimDeadline: 1_800_000_100,
    submitDeadline: 1_800_000_200,
    reviewDeadline: 1_800_000_300,
    minPaid: 0,
  };

  it('carries the signature of the key the action belongs to', async () => {
    const data = await escrowActions.claimSlot(key, market, 'aa'.repeat(32));
    const call = readEscrowCall(data)!;

    expect(call.functionName).toBe('claimSlot');
    const [taskId, executor, signature] = call.args as [Hex, Hex, Hex];
    expect(executor.toLowerCase()).toBe(keyOf(key));
    const signer = await recoverTypedDataAddress({
      domain: escrowDomain(market),
      types: ESCROW_TYPES,
      primaryType: 'Claim',
      message: { taskId },
      signature,
    });
    expect(signer.toLowerCase()).toBe(keyOf(key));
  });

  it('knows the task id before anything is sent, and it depends on every parameter', async () => {
    const { taskId } = await escrowActions.postTask(key, market, params, { validAfter: 0, validBefore: 1 });

    expect(taskId).toBe(taskIdOf(market.chainId, market.escrow, keyOf(key), params));
    expect(taskIdOf(market.chainId, market.escrow, keyOf(key), { ...params, reward: 1n })).not.toBe(taskId);
    expect(taskIdOf(1, market.escrow, keyOf(key), params)).not.toBe(taskId);
    expect(slotIdOf(taskId, keyOf(key))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reads escrow calls and nothing else', async () => {
    const close = await escrowActions.closeTask(key, market, 'aa'.repeat(32), { claimed: 2, submitted: 2 }, 1_900_000_000);
    const read = readEscrowCall(close);
    expect(read?.functionName).toBe('closeTask');
    // The task, the counts the customer reviewed and the time the call is good until, then the signature.
    expect(read?.args.slice(0, 4)).toEqual([`0x${'aa'.repeat(32)}`, 2, 2, 1_900_000_000n]);
    expect(readEscrowCall(registryCalls.withdraw().data)).toBeNull();
    expect(readEscrowCall('0x1234')).toBeNull();
    expect(readEscrowCall('not hex')).toBeNull();
  });
});

describe('task phases', () => {
  const T0 = 1_800_000_000;
  const task = (overrides: Partial<TaskRecord> = {}): TaskRecord => ({
    id: '01'.repeat(32),
    customer: `0x${'c'.repeat(40)}`,
    protocolHash: '02'.repeat(32),
    category: 3,
    reward: '5000000',
    slots: 2,
    claimed: 0,
    submitted: 0,
    payable: 0,
    claimDeadline: T0 + 100,
    submitDeadline: T0 + 200,
    reviewDeadline: T0 + 300,
    closed: false,
    refunded: false,
    minPaid: 0,
    ...overrides,
  });

  it('follows a task through its phases', () => {
    expect(taskPhase(task(), T0)).toBe('open');
    // With nobody working, there is nothing to wait for once claiming is over.
    expect(taskPhase(task(), T0 + 100)).toBe('review');

    const claimed = task({ claimed: 1 });
    expect(taskPhase(claimed, T0 + 50)).toBe('open');
    expect(taskPhase(claimed, T0 + 100)).toBe('working');
    expect(taskPhase(claimed, T0 + 200)).toBe('review');
    expect(taskPhase(claimed, T0 + 300)).toBe('settled');
  });

  it('keeps results sealed while another executor could still hand one in', () => {
    const one = task({ claimed: 1, submitted: 1, payable: 1 });

    // One slot is still free and claiming is open.
    expect(resultsRevealed(one, T0 + 50)).toBe(false);
    // Claiming is over and everyone who claimed has submitted.
    expect(resultsRevealed(one, T0 + 100)).toBe(true);
    expect(taskPhase(one, T0 + 100)).toBe('review');
  });

  it('reveals results as soon as every slot has one, or the customer closes the task', () => {
    expect(resultsRevealed(task({ claimed: 2, submitted: 1 }), T0 + 50)).toBe(false);
    expect(resultsRevealed(task({ claimed: 2, submitted: 2 }), T0 + 50)).toBe(true);
    expect(taskPhase(task({ claimed: 1, submitted: 1, closed: true }), T0 + 50)).toBe('settled');
  });
});
