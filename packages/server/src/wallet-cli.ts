// Command-line entry: `npm run wallet -- new | show | collect` from the repository root.
//
//   new      makes a key for a server wallet and prints it with its address
//   show     the address, the ETH and the USDC of the wallet in EFFECTORS_WALLET_KEY,
//            and the ETH of its relay wallets
//   collect  sends the ETH of the relay wallets back to the server wallet
//
// A server pays the fees of its users in ETH. On the local network the first
// account anvil funds is used. On a public network the operator makes a key,
// sends ETH to its address, and starts the server with the key. A server set
// to send from several wallets (EFFECTORS_RELAY_WALLETS) makes the others from
// that key and tops them up from the server wallet.
//
// Settings: EFFECTORS_NETWORK, EFFECTORS_RPC_URL as for the server,
// EFFECTORS_WALLET_KEY and EFFECTORS_RELAY_WALLETS.

import { formatEther, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { formatUsdc } from '@effectors/protocol';
import {
  ANVIL_KEY,
  ConfigError,
  LOCAL_NETWORK,
  MAX_RELAY_WALLETS,
  accountOf,
  isPrivateKey,
  networkFromEnv,
  publicClientOf,
  relayWalletKey,
  tokenAbi,
  walletClientOf,
  type Env,
} from '@effectors/protocol/node';

const USAGE = `Usage: npm run wallet -- <command>

  new      Make a key for a new wallet and print it with the wallet's address. Nothing is saved.
  show     Show the address, the ETH and the USDC of the wallet in EFFECTORS_WALLET_KEY,
           and the ETH of the relay wallets made from it (EFFECTORS_RELAY_WALLETS).
  collect  Send the ETH of every relay wallet made from that key back to it. Run it while the server is stopped.
`;

/** Left in a relay wallet that is emptied: more than the fee of the transfer, the L1 part of it included. */
const COLLECT_RESERVE = 10n ** 13n;

function relayCount(env: Env): number {
  const raw = env['EFFECTORS_RELAY_WALLETS'];
  if (raw === undefined || raw === '') return 1;
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > MAX_RELAY_WALLETS) {
    throw new ConfigError(`EFFECTORS_RELAY_WALLETS must be a whole number from 1 to ${MAX_RELAY_WALLETS}`);
  }
  return count;
}

function keyFrom(env: Env, network: string): Hex {
  const key = env['EFFECTORS_WALLET_KEY']?.toLowerCase() || (network === LOCAL_NETWORK.name ? ANVIL_KEY : undefined);
  if (key === undefined) throw new ConfigError(`EFFECTORS_WALLET_KEY is required on the ${network} network`);
  if (!isPrivateKey(key)) throw new ConfigError('EFFECTORS_WALLET_KEY must be a private key: 0x and 64 hex characters');
  return key;
}

function makeNew(): void {
  const key = generatePrivateKey();
  console.log(
    [
      'A new wallet. Its address is the same on every network.',
      '',
      `  EFFECTORS_WALLET_KEY=${key}`,
      `  address  ${privateKeyToAccount(key).address.toLowerCase()}`,
      '',
      'The key is the wallet: whoever has it can spend what the wallet holds. It was not saved anywhere;',
      'put it where the server reads its settings, and keep a copy.',
      'Send ETH to the address on the network the server runs on: the server pays its users\' fees from it.',
    ].join('\n'),
  );
}

async function show(env: Env): Promise<void> {
  const network = networkFromEnv(env);
  const key = keyFrom(env, network.name);
  const count = relayCount(env);
  const address = privateKeyToAccount(key).address;
  const client = publicClientOf(network);
  const lines = [`Wallet on ${network.name}`, `  address  ${address.toLowerCase()}`, `  ETH      ${formatEther(await client.getBalance({ address }))}`];
  if (network.usdc !== null) {
    const units = await client.readContract({ address: network.usdc as Hex, abi: tokenAbi, functionName: 'balanceOf', args: [address] });
    lines.push(`  USDC     ${formatUsdc(units)}`);
  }
  if (count > 1) {
    lines.push('', `Relay wallets made from it (EFFECTORS_RELAY_WALLETS=${count}); the server tops them up itself:`);
    for (let index = 2; index <= count; index++) {
      const relay = accountOf(relayWalletKey(key, index)).address;
      lines.push(`  ${index.toString().padStart(2)}  ${relay.toLowerCase()}  ETH ${formatEther(await client.getBalance({ address: relay }))}`);
    }
  }
  console.log(lines.join('\n'));
}

async function collect(env: Env): Promise<void> {
  const network = networkFromEnv(env);
  const key = keyFrom(env, network.name);
  const to = privateKeyToAccount(key).address;
  const client = publicClientOf(network);
  let total = 0n;
  // Every relay wallet there can be, not only as many as the settings name now: the number may have been larger before.
  for (let index = 2; index <= MAX_RELAY_WALLETS; index++) {
    const account = accountOf(relayWalletKey(key, index));
    const held = await client.getBalance({ address: account.address });
    const fees = await client.estimateFeesPerGas();
    const value = held - 21_000n * fees.maxFeePerGas - COLLECT_RESERVE;
    if (value <= 0n) continue;
    const wallet = walletClientOf(network, account);
    const hash = await wallet.sendTransaction({
      to,
      value,
      gas: 21_000n,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      account,
      chain: wallet.chain,
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`The transfer from relay wallet ${index} in ${hash} failed`);
    console.log(`  ${index.toString().padStart(2)}  ${account.address.toLowerCase()}  sent ${formatEther(value)} ETH`);
    total += value;
  }
  console.log(
    total === 0n
      ? `The relay wallets of ${to.toLowerCase()} hold nothing worth sending back.`
      : `Sent ${formatEther(total)} ETH back to the server wallet ${to.toLowerCase()}.`,
  );
}

const command = process.argv[2];
try {
  if (command === 'new' && process.argv.length === 3) makeNew();
  else if (command === 'show' && process.argv.length === 3) await show(process.env);
  else if (command === 'collect' && process.argv.length === 3) await collect(process.env);
  else {
    console.error(USAGE);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof ConfigError ? `Configuration: ${error.message}` : error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
