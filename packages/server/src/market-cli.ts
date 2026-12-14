// Command-line entry: `npm run market -- <command>` from the repository root.
//
//   deploy       puts the two contracts of a new market on chain
//   show         says what is deployed at a registry address
//   upgrade      makes a market run the code of this build, with the upgrade key
//   encrypt-key  makes an encrypted copy of an unencrypted upgrade key
//
// Deploying is kept out of the server on purpose. On a public network it
// costs fees and makes the key the contracts can be changed with, and neither
// should happen because a setting was left empty. (On the local network the
// server still deploys a throwaway market by itself.)
//
// On a public network the upgrade key is kept encrypted with a password, in
// the Ethereum keystore format (`upgrade-key.json`), and the password is asked
// for in the terminal each time the key is used. On the local network it is a
// plain file (`upgrade-key`), since nothing there is worth anything.
//
// Settings, all from the environment:
//
//   EFFECTORS_NETWORK, EFFECTORS_RPC_URL   as for the server
//   EFFECTORS_WALLET_KEY    the wallet that pays the fees (deploy, upgrade)
//   EFFECTORS_MARKET_DIR    where the upgrade key and the record are kept;
//                           .effectors/market by default
//   EFFECTORS_REGISTRY      the market to look at or to change; by default the
//                           one recorded in the folder above
//   EFFECTORS_UPGRADE_PASSWORD
//                           the upgrade key's password, for scripts and tests;
//                           left empty, it is asked for in the terminal

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { normalAddress } from '@effectors/protocol';
import {
  ANVIL_KEY,
  ConfigError,
  LOCAL_NETWORK,
  WrongPassword,
  accountOf,
  decryptKey,
  deployMarket,
  encryptKey,
  inspectMarket,
  isPrivateKey,
  keystoreAddress,
  networkFromEnv,
  publicClientOf,
  readKeyFile,
  readKeystore,
  readMarketRecord,
  upgradeMarket,
  visible,
  visibleLine,
  writeKeystore,
  type ContractReport,
  type Env,
  type NetworkConfig,
  type PrivateKey,
} from '@effectors/protocol/node';

const USAGE = `Usage: npm run market -- <command>

  deploy         Deploy the escrow and registry contracts of a new market.
  show           Show what is deployed at EFFECTORS_REGISTRY, or at the market recorded in the market folder.
  upgrade        Put the code of this build behind that market's contracts. Needs the upgrade key.
  encrypt-key    Make an encrypted copy (upgrade-key.json) of an unencrypted upgrade key (upgrade-key).
`;

const marketDir = (env: Env): string => path.resolve(env['EFFECTORS_MARKET_DIR'] || path.join('.effectors', 'market'));

// What a market's contracts say of themselves (VERSION, the token's symbol, a
// revert reason) is written by whoever deployed them, and `show` is how an
// operator checks a market someone else names: escape sequences in it could
// rewrite the lines that say whether the code is this build's.
const say = (text: string) => console.log(visible(text));
const log = (line: string) => say(`[market] ${line}`);

/** The wallet that pays: the one in the settings, or on the local network the first one anvil funds. */
function walletKeyFrom(env: Env, network: NetworkConfig): PrivateKey {
  const key = env['EFFECTORS_WALLET_KEY']?.toLowerCase() || (network.name === LOCAL_NETWORK.name ? ANVIL_KEY : undefined);
  if (key === undefined) throw new ConfigError(`EFFECTORS_WALLET_KEY is required on the ${network.name} network`);
  if (!isPrivateKey(key)) throw new ConfigError('EFFECTORS_WALLET_KEY must be a private key: 0x and 64 hex characters');
  return key;
}

/** The market the settings name, or the one the market folder records. */
function registryFrom(env: Env, network: NetworkConfig): string {
  const dir = marketDir(env);
  const given = env['EFFECTORS_REGISTRY'] || readMarketRecord(path.join(dir, `market-${network.name}.json`))?.registry;
  if (!given) throw new ConfigError(`Set EFFECTORS_REGISTRY: ${dir} records no market on the ${network.name} network`);
  const registry = normalAddress(given);
  if (registry === null) throw new ConfigError('EFFECTORS_REGISTRY must be a contract address: 0x and 40 hex characters');
  return registry;
}

// --- the upgrade key

const keyFiles = (env: Env) => ({
  encrypted: path.join(marketDir(env), 'upgrade-key.json'),
  plain: path.join(marketDir(env), 'upgrade-key'),
});

/** Reads a line from the terminal without showing it. */
function askHidden(question: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    return Promise.reject(new ConfigError('The upgrade key needs its password: run this in a terminal, or set EFFECTORS_UPGRADE_PASSWORD'));
  }
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  let typed = '';
  return new Promise((resolve, reject) => {
    const finish = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stdout.write('\n');
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          finish();
          resolve(typed);
          return;
        }
        if (char === '\u0003') {
          finish();
          reject(new Error('Stopped'));
          return;
        }
        typed = char === '\u007f' || char === '\b' ? typed.slice(0, -1) : typed + char;
      }
    };
    stdin.on('data', onData);
  });
}

const MIN_PASSWORD = 12;

/** A new password, typed twice. */
async function newPassword(env: Env): Promise<string> {
  const given = env['EFFECTORS_UPGRADE_PASSWORD'];
  if (given !== undefined && given !== '') {
    if (given.length < MIN_PASSWORD) throw new ConfigError(`EFFECTORS_UPGRADE_PASSWORD must have at least ${MIN_PASSWORD} characters`);
    return given;
  }
  say(
    [
      'The upgrade key will be kept encrypted with a password. Without the password the key cannot be used,',
      'and nobody can recover either: write the password down and keep it apart from the key file.',
    ].join('\n'),
  );
  for (;;) {
    const first = await askHidden(`Password (at least ${MIN_PASSWORD} characters): `);
    if (first.length < MIN_PASSWORD) {
      say(`It has ${first.length} characters; use at least ${MIN_PASSWORD}.`);
      continue;
    }
    if ((await askHidden('The same password again: ')) === first) return first;
    say('The two do not match. Once more.');
  }
}

/** The upgrade key, opened with its password if it is encrypted. Null when the folder holds none. */
async function upgradeKeyFrom(env: Env, network: NetworkConfig): Promise<PrivateKey | null> {
  const { encrypted, plain } = keyFiles(env);
  const keystore = readKeystore(encrypted);
  if (keystore !== null) {
    const given = env['EFFECTORS_UPGRADE_PASSWORD'];
    for (let attempt = 1; ; attempt++) {
      const password = given || (await askHidden(`Password of the upgrade key (${encrypted}): `));
      try {
        return await decryptKey(keystore, password);
      } catch (error) {
        if (!(error instanceof WrongPassword) || given || attempt === 3) throw error;
        say('That password does not open it.');
      }
    }
  }
  const key = readKeyFile(plain);
  if (key !== null && network.name !== LOCAL_NETWORK.name) {
    console.warn(`[market] the upgrade key in ${plain} is not encrypted: run \`npm run market -- encrypt-key\``);
  }
  return key;
}

/** The address of the upgrade key in the folder, read without its password. Null when the folder holds none. */
function upgradeKeyAddress(env: Env): string | null {
  const { encrypted, plain } = keyFiles(env);
  const keystore = readKeystore(encrypted);
  if (keystore !== null) return keystoreAddress(keystore);
  const key = readKeyFile(plain);
  return key === null ? null : accountOf(key).address.toLowerCase();
}

async function heldUpgradeKey(env: Env, network: NetworkConfig): Promise<PrivateKey> {
  const key = await upgradeKeyFrom(env, network);
  if (key === null) {
    throw new ConfigError(`There is no upgrade key in ${marketDir(env)}. Only the key the market was deployed with can change it`);
  }
  return key;
}

// --- commands

async function deploy(env: Env): Promise<void> {
  const network = networkFromEnv(env);
  const dir = marketDir(env);
  const walletKey = walletKeyFrom(env, network);
  let owner: { address: string; file: string } | undefined;
  if (network.name !== LOCAL_NETWORK.name) {
    const { encrypted, plain } = keyFiles(env);
    const begun = readMarketRecord(path.join(dir, `market-${network.name}.json`));
    const held = readKeystore(encrypted) !== null || readKeyFile(plain) !== null;
    if (begun === null) {
      // A new market gets a new key: a key that already owns another market, or
      // has lain unencrypted, is not handed a market of real money as well.
      if (held) {
        throw new ConfigError(
          `${dir} holds the upgrade key of another market. A new market gets a new key: set EFFECTORS_MARKET_DIR to an empty folder`,
        );
      }
      // The key is on disk, encrypted, and known to open, before anything is sent.
      const key = generatePrivateKey();
      const password = await newPassword(env);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeKeystore(encrypted, await encryptKey(key, password));
      const back = readKeystore(encrypted);
      if (back === null || (await decryptKey(back, password)) !== key) throw new Error(`${encrypted} does not give back the key it was written with`);
      owner = { address: accountOf(key).address.toLowerCase(), file: encrypted };
    } else if (readKeystore(encrypted) !== null) {
      // Taking up a deployment cut short: the key must open, and must be the one it began with.
      const key = await heldUpgradeKey(env, network);
      owner = { address: accountOf(key).address.toLowerCase(), file: encrypted };
    } else if (readKeyFile(plain) !== null) {
      // A deployment begun before keys were encrypted is finished with the key it began with.
      console.warn(`[market] the upgrade key in ${plain} is not encrypted: run \`npm run market -- encrypt-key\` afterwards`);
    } else {
      throw new ConfigError(`${dir} records a market on ${network.name}, but holds no upgrade key to finish or check it with`);
    }
  }
  const deployed = await deployMarket({ network, walletKey, dir, owner, log });
  const { record } = deployed;
  say(
    [
      '',
      deployed.fresh ? `A market is deployed on ${record.network}.` : `This folder already records a market on ${record.network}; nothing was deployed.`,
      `  escrow    ${record.escrow}`,
      `  registry  ${record.registry}`,
      `  token     ${record.token}`,
      '',
      'Every server of the market is started with the registry address:',
      `  EFFECTORS_REGISTRY=${record.registry}`,
      '',
      `The upgrade key is in ${deployed.upgradeKeyFile}; its address ${record.owner} owns both contracts.`,
      "Whoever holds it can replace the code of both contracts, which is how the market's rules change;",
      'without it nobody can, and it cannot be made again. Keep a copy off this machine, and keep it private.',
      `The record of the deployment is in ${deployed.recordFile}.`,
    ].join('\n'),
  );
}

function describe(name: string, report: ContractReport, ownKey: string | null): string[] {
  return [
    `  ${name.padEnd(8)}  ${report.address}`,
    `            version: ${report.version === null ? 'unknown' : visibleLine(report.version)}`,
    report.sameBuild ? '            code: the same as in this build' : `            code: NOT the code of this build (${report.implementation})`,
    report.owner === null
      ? '            upgrades: nobody can replace the code of this contract'
      : `            upgrades: only ${report.owner}${report.owner === ownKey ? ' (the key in the market folder)' : ''}`,
  ];
}

async function show(env: Env): Promise<void> {
  const network = networkFromEnv(env);
  const registry = registryFrom(env, network);

  // The key is only looked at here, never made or opened: its address is enough.
  const ownKey = upgradeKeyAddress(env);
  const report = await inspectMarket(publicClientOf(network), registry);
  say(
    [
      `Market on ${network.name}`,
      ...describe('registry', report.registry, ownKey),
      ...describe('escrow', report.escrow, ownKey),
      `  token     ${report.token.address} (${visibleLine(report.token.symbol)})`,
      `  events from block ${report.startBlock}`,
    ].join('\n'),
  );
  if (!report.escrow.sameBuild || !report.registry.sameBuild) process.exitCode = 2;
}

async function upgrade(env: Env): Promise<void> {
  const network = networkFromEnv(env);
  const registry = registryFrom(env, network);
  const upgradeKey = await heldUpgradeKey(env, network);
  // New code goes on chain before the switch; a run that stops in between takes it up from this note.
  const note = path.join(marketDir(env), `upgrade-${network.name}.json`);
  const deployed: Partial<Record<'escrow' | 'registry', string>> = existsSync(note) ? JSON.parse(readFileSync(note, 'utf8')) : {};
  const changed = await upgradeMarket({
    network,
    walletKey: walletKeyFrom(env, network),
    upgradeKey,
    registry,
    deployed,
    onDeployed: (name, address) => {
      deployed[name] = address;
      writeFileSync(note, `${JSON.stringify(deployed, null, 2)}\n`);
    },
    log,
  });
  rmSync(note, { force: true });
  say(
    changed.length === 0
      ? `The market at ${registry} runs the code of this build already; nothing was changed.`
      : [
          '',
          `The market at ${registry} now runs the code of this build. Replaced: ${changed.join(', ')}.`,
          'Servers of the build before this one refuse the market from their next start:',
          'every operator of the market has to move to this release.',
        ].join('\n'),
  );
}

async function encryptPlainKey(env: Env): Promise<void> {
  const { encrypted, plain } = keyFiles(env);
  if (existsSync(encrypted)) throw new ConfigError(`${encrypted} exists already; it was left as it is`);
  const key = readKeyFile(plain);
  if (key === null) throw new ConfigError(`There is no unencrypted upgrade key at ${plain}`);
  const password = await newPassword(env);
  writeKeystore(encrypted, await encryptKey(key, password));
  // Read back what was written before saying anything about the old file.
  const back = readKeystore(encrypted);
  if (back === null || (await decryptKey(back, password)) !== key) throw new Error(`${encrypted} does not give back the key; keep ${plain}`);
  say(
    [
      `The upgrade key ${accountOf(key).address.toLowerCase()} is now also in ${encrypted}, encrypted with the password.`,
      'From now on the commands use the encrypted copy and ask for its password.',
      `The unencrypted ${plain} is still there. Once the encrypted file has a copy off this machine and the`,
      'password is written down, delete the unencrypted file and every copy of it.',
    ].join('\n'),
  );
}

const commands: Record<string, (env: Env) => Promise<void>> = {
  deploy,
  show,
  upgrade,
  'encrypt-key': encryptPlainKey,
};

const command = commands[process.argv[2] ?? ''];
if (command === undefined || process.argv.length > 3) {
  console.error(USAGE);
  process.exit(1);
}
try {
  await command(process.env);
} catch (error) {
  console.error(visible(error instanceof ConfigError ? `Configuration: ${error.message}` : error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
