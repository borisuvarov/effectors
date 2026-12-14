// Who this browser is on the market.
//
// An executor is known to the contract by the address of a key this browser
// made, not by a wallet, so nothing needs to be installed and the reward can
// be paid to any address. The key signs what the executor does; the server
// only sends it. It sits in this browser's storage and nowhere else: clearing
// site data loses it, and with it the right to hand in results and collect
// payments for the tasks taken with it. Hence the backup.

import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { fromHex, randomBytes32, toHex } from '@effectors/protocol';

const SECRET_KEY = 'effectors:secret';
/** Holds the executor key of the secret whose backup was shown, so the mark never passes to another key. */
const BACKED_UP_KEY = 'effectors:secret-backed-up';
const UNREADABLE_KEY = 'effectors:secret-unreadable';

export type Identity = {
  /** The private key, 32 bytes. */
  secret: Uint8Array;
  /** How the contract knows this person when they do work: the key's address. */
  executorKey: string;
  /** Signs this person's actions. */
  signer: PrivateKeyAccount;
};

/** The account of a private key, or null when the bytes cannot be one. */
const accountOf = (secretHex: string): PrivateKeyAccount | null => {
  try {
    return privateKeyToAccount(`0x${secretHex}`);
  } catch {
    return null;
  }
};

const identityOf = (secretHex: string, account: PrivateKeyAccount): Identity => ({
  secret: fromHex(secretHex),
  executorKey: account.address.toLowerCase(),
  signer: account,
});

export function loadIdentity(): Identity {
  const stored = localStorage.getItem(SECRET_KEY);
  const account = stored !== null && /^[0-9a-f]{64}$/.test(stored) ? accountOf(stored) : null;
  if (stored !== null && account !== null) return identityOf(stored, account);
  // Whatever was there is set aside, not thrown away: it may be a damaged copy of a key that holds work.
  if (stored !== null) localStorage.setItem(UNREADABLE_KEY, stored);
  for (;;) {
    const fresh = toHex(randomBytes32());
    const made = accountOf(fresh);
    if (made === null) continue;
    localStorage.setItem(SECRET_KEY, fresh);
    return identityOf(fresh, made);
  }
}

/**
 * The key as the text a person keeps as a backup: the private key, then the
 * first eight characters of its address. A copy with a wrong character does
 * not fit its own ending, so a typing mistake is caught instead of making a
 * new key.
 */
export const backupText = (identity: Identity): string => toHex(identity.secret) + identity.executorKey.slice(2, 10);

export const isBackedUp = (identity: Identity): boolean => localStorage.getItem(BACKED_UP_KEY) === identity.executorKey;

export const markBackedUp = (identity: Identity): void => localStorage.setItem(BACKED_UP_KEY, identity.executorKey);

/** The key in a backup text, or why the text is not one. Spaces and line breaks in the text do not matter. */
export function readBackup(text: string): { secret: string; executorKey: string } | 'not-a-backup' | 'mistyped' {
  const cleaned = text.replace(/\s+/g, '').toLowerCase();
  if (!/^[0-9a-f]{72}$/.test(cleaned)) return 'not-a-backup';
  const secret = cleaned.slice(0, 64);
  const account = accountOf(secret);
  if (account === null) return 'mistyped';
  const key = account.address.toLowerCase();
  return key.slice(2, 10) === cleaned.slice(64) ? { secret, executorKey: key } : 'mistyped';
}

/**
 * Replaces this browser's key with one from a backup. Returns why not when
 * the text is not a backup. The page has to be loaded again afterwards.
 */
export function restoreIdentity(text: string): 'ok' | 'not-a-backup' | 'mistyped' {
  const backup = readBackup(text);
  if (typeof backup === 'string') return backup;
  localStorage.setItem(SECRET_KEY, backup.secret);
  // It came from a backup, so one exists.
  localStorage.setItem(BACKED_UP_KEY, backup.executorKey);
  return 'ok';
}

/**
 * Calls `changed` when another tab of this browser replaces the key. A page
 * that went on with the old key would take tasks with a key stored nowhere.
 */
export function watchIdentity(changed: () => void): () => void {
  const listener = (event: StorageEvent) => {
    if (event.key === SECRET_KEY || event.key === null) changed();
  };
  window.addEventListener('storage', listener);
  return () => window.removeEventListener('storage', listener);
}
