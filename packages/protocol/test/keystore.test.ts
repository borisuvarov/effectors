import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generatePrivateKey } from 'viem/accounts';
import { WrongPassword, accountOf, asKeystore, decryptKey, encryptKey, keystoreAddress, readKeystore, writeKeystore } from '../src/node/index.js';

// Tests use a cheap scrypt; the real cost is KEYSTORE_SCRYPT_N.
const CHEAP = 1024;
const dir = mkdtempSync(path.join(tmpdir(), 'effectors-keystore-'));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('keystore', () => {
  it('gives back the key for the right password only', async () => {
    const key = generatePrivateKey();
    const keystore = await encryptKey(key, 'correct horse battery staple', CHEAP);

    expect(keystoreAddress(keystore)).toBe(accountOf(key).address.toLowerCase());
    expect(JSON.stringify(keystore)).not.toContain(key.slice(2));
    expect(await decryptKey(keystore, 'correct horse battery staple')).toBe(key);
    await expect(decryptKey(keystore, 'correct horse battery stapler')).rejects.toBeInstanceOf(WrongPassword);
  });

  it('opens a keystore Foundry made', async () => {
    // Made by `cast wallet new <dir> --unsafe-password 'test password'`; Foundry leaves the address out.
    const foundry = asKeystore(
      {
        crypto: {
          cipher: 'aes-128-ctr',
          cipherparams: { iv: '3e965590a8341df1d81107c15a91e5d6' },
          ciphertext: '6c5d9470eea57f7a4be9e32a8e728c5bf4b6556542c02ac49011767f65bc87b0',
          kdf: 'scrypt',
          kdfparams: { dklen: 32, n: 8192, p: 1, r: 8, salt: 'be1b5876309d2a7f9970a06d34ad104906edb71f6453fee080cd6fcc70bceb2c' },
          mac: 'ff483df5c5e1f02850613acef9157e2eb6d482a87647590259bf7909ad82f6f2',
        },
        id: 'bc36f7da-c7f5-41b5-a03a-867e1836e70b',
        version: 3,
      },
      'the Foundry keystore',
    );

    const key = await decryptKey(foundry, 'test password');

    expect(accountOf(key).address).toBe('0x80D7Cd656A4C48f61a7F3021f9Ba3d9ac4b78640');
    expect(keystoreAddress(foundry)).toBeNull();
  });

  it('notices a file that names another address than its key', async () => {
    const keystore = await encryptKey(generatePrivateKey(), 'pw', CHEAP);
    const other = { ...keystore, address: accountOf(generatePrivateKey()).address.slice(2).toLowerCase() };

    await expect(decryptKey(other, 'pw')).rejects.toThrow(/does not belong to the address it names/);
  });

  it('writes a file only its owner reads, and never over another', async () => {
    const file = path.join(dir, 'key.json');
    const keystore = await encryptKey(generatePrivateKey(), 'pw', CHEAP);
    writeKeystore(file, keystore);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readKeystore(file)).toEqual(keystore);
    expect(() => writeKeystore(file, keystore)).toThrow(/EEXIST/);
    expect(readKeystore(path.join(dir, 'none.json'))).toBeNull();
  });

  it('leaves a file that is not a keystore as it is', () => {
    const file = path.join(dir, 'broken.json');
    writeFileSync(file, '{"version": 3}');

    expect(() => readKeystore(file)).toThrow(/is not an Ethereum keystore/);
    expect(readFileSync(file, 'utf8')).toBe('{"version": 3}');
  });
});
