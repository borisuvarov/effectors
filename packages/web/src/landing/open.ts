// The line under the landing page's button: how many tasks are open on this
// server and what the best of them pays.

import { formatUsdc } from '@effectors/protocol';

/**
 * `rewards` are the rewards of the open tasks the server listed, in USDC
 * units; `more` says the server has open tasks beyond them. With more tasks
 * than were listed the best reward is not known, so the line leaves it out.
 */
export function openTasksLine(rewards: readonly string[], more: boolean): string {
  const count = rewards.length;
  if (count === 0) return 'No task is open on this server right now.';
  if (more) return `More than ${count} tasks are open on this server right now.`;
  const best = rewards.map((reward) => BigInt(reward)).reduce((a, b) => (a > b ? a : b));
  const pay = `${formatUsdc(best)} USDC a result`;
  return count === 1 ? `One task is open right now, paying ${pay}.` : `${count} tasks are open right now, paying up to ${pay}.`;
}
