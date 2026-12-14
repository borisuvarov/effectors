// Small helpers for showing things to a person.

export const shorten = (text: string, head = 8, tail = 6): string =>
  text.length <= head + tail + 1 ? text : `${text.slice(0, head)}…${text.slice(-tail)}`;

/** "1 result", "3 results". */
export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "820 bytes", "1.4 MB". */
export function formatBytes(size: number): string {
  if (size < 1000) return count(size, 'byte');
  const units = ['kB', 'MB', 'GB', 'TB'];
  let value = size;
  let unit = -1;
  do {
    value /= 1000;
    unit += 1;
  } while (value >= 999.5 && unit < units.length - 1);
  return `${value < 9.95 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** Turns anything a server, the network or a library throws into a readable line. */
export function errorMessage(error: unknown, depth = 0): string {
  if (depth > 5 || error == null) return 'Unknown error';
  if (typeof error === 'string') return error || 'Unknown error';
  if (typeof error !== 'object') return String(error);
  const e = error as Record<string, unknown>;
  // viem keeps the short version of what went wrong apart from the details.
  if (typeof e['shortMessage'] === 'string' && e['shortMessage']) return e['shortMessage'];
  if (typeof e['message'] === 'string' && e['message']) return e['message'];
  return errorMessage(e['cause'], depth + 1);
}

/** The network a market is on, as a person reads it. */
export const networkTitle = (network: string): string =>
  network === 'base' ? 'Base' : network === 'base-sepolia' ? 'Base Sepolia, the test network of Base' : 'the local test network';
