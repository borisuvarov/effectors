import { beforeEach, describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { toHex } from '@effectors/protocol';
import { backupText, isBackedUp, loadIdentity, markBackedUp, readBackup, restoreIdentity } from '../src/lib/identity';
import { clockAhead } from '../src/lib/hooks';

const SECRET = '5e'.repeat(32);
/** The address of the key: what the market knows it by. */
const KEY = privateKeyToAccount(`0x${SECRET}`).address.toLowerCase();

describe("the key in a browser's storage", () => {
  let kept: Map<string, string>;

  beforeEach(() => {
    kept = new Map();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    };
  });

  it('is made once and found again', () => {
    const first = loadIdentity();

    expect(toHex(first.secret)).toMatch(/^[0-9a-f]{64}$/);
    expect(first.executorKey).toBe(privateKeyToAccount(`0x${toHex(first.secret)}`).address.toLowerCase());
    expect(first.signer.address.toLowerCase()).toBe(first.executorKey);
    expect(loadIdentity().executorKey).toBe(first.executorKey);
  });

  it('sets aside a stored value it cannot read, rather than write over it', () => {
    // A copy of a key damaged by hand: still the closest thing to that key there is.
    kept.set('effectors:secret', SECRET.toUpperCase());

    const made = loadIdentity();

    expect(toHex(made.secret)).not.toBe(SECRET);
    expect([...kept.values()]).toContain(SECRET.toUpperCase());
  });

  it('gives a backup that ends in a check of itself', () => {
    kept.set('effectors:secret', SECRET);

    const backup = backupText(loadIdentity());

    expect(backup).toBe(SECRET + KEY.slice(2, 10));
    expect(readBackup(backup)).toEqual({ secret: SECRET, executorKey: KEY });
    // Copied from paper in capitals and in groups.
    expect(readBackup(`  ${backup.toUpperCase().replace(/(.{8})/g, '$1 ')}\n`)).toEqual({ secret: SECRET, executorKey: KEY });
  });

  it('catches a backup with a wrong character instead of making a new key of it', () => {
    const backup = SECRET + KEY.slice(2, 10);
    const wrong = `${backup[0] === '0' ? '1' : '0'}${backup.slice(1)}`;
    const before = loadIdentity().executorKey;

    expect(readBackup(wrong)).toBe('mistyped');
    expect(restoreIdentity(wrong)).toBe('mistyped');
    expect(restoreIdentity(SECRET)).toBe('not-a-backup');
    expect(restoreIdentity('not a key')).toBe('not-a-backup');
    // Zero is no private key: a backup of it can only be a mistake.
    expect(readBackup('0'.repeat(72))).toBe('mistyped');
    expect(loadIdentity().executorKey).toBe(before);
  });

  it('replaces the key with one from a backup, which then needs no backup', () => {
    const before = loadIdentity();
    expect(isBackedUp(before)).toBe(false);

    expect(restoreIdentity(SECRET + KEY.slice(2, 10))).toBe('ok');

    const after = loadIdentity();
    expect(after.executorKey).toBe(KEY);
    expect(isBackedUp(after)).toBe(true);
  });

  it('counts a backup for the key it was made of only', () => {
    const first = loadIdentity();
    markBackedUp(first);
    expect(isBackedUp(first)).toBe(true);

    // Another tab restores another key; the mark made here must not pass to a key nobody saved.
    kept.set('effectors:secret', SECRET);
    const second = loadIdentity();
    expect(isBackedUp(second)).toBe(false);
    markBackedUp(second);
    expect(isBackedUp(first)).toBe(false);
  });
});

describe("the server's clock against this computer's", () => {
  it('takes a small difference for the time an answer takes', () => {
    expect(clockAhead(1000, 999_000, 1_001_000)).toBe(0);
    expect(clockAhead(1004, 999_000, 1_001_000)).toBe(0);
    expect(clockAhead(991, 999_000, 1_001_000)).toBe(0);
  });

  it('follows the server when this computer is minutes off', () => {
    // This computer is ten minutes fast: the server's time is behind it.
    expect(clockAhead(400, 999_000, 1_001_000)).toBe(-600);
    expect(clockAhead(1600, 999_000, 1_001_000)).toBe(600);
  });
});
