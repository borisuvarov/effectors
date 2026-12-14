// Rewards are paid in USDC, counted on chain in its smallest unit:
// 1 USDC = 1,000,000 units.

export const USDC_DECIMALS = 6;
export const UNITS_PER_USDC = 1_000_000n;

/** "5" or "0.25" for an amount in units. */
export function formatUsdc(units: bigint): string {
  const negative = units < 0n;
  const value = negative ? -units : units;
  const whole = value / UNITS_PER_USDC;
  const fraction = (value % UNITS_PER_USDC).toString().padStart(USDC_DECIMALS, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${fraction ? `${whole}.${fraction}` : `${whole}`}`;
}

/** Parses "5" or "0.25" USDC into units. Returns null when the text is not an amount. */
export function parseUsdc(text: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!match) return null;
  return BigInt(match[1]!) * UNITS_PER_USDC + BigInt((match[2] ?? '').padEnd(USDC_DECIMALS, '0'));
}
