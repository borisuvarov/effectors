// Dates and durations as a person reads them. Times on chain are seconds
// since the Unix epoch; the site shows them in the browser's own time zone.

const sameYear = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const otherYear = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const dayOnly = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });

/** "14 Dec, 18:00", with the year when it is not this one. */
export function formatMoment(seconds: number, nowSeconds: number): string {
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return 'never';
  const format = date.getFullYear() === new Date(nowSeconds * 1000).getFullYear() ? sameYear : otherYear;
  return format.format(date);
}

/** "14 Dec". */
export const formatDay = (seconds: number): string => dayOnly.format(new Date(seconds * 1000));

/** The same moment in UTC, for a tooltip. */
export const formatUtc = (seconds: number): string => {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? '' : `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

/** A span of time in the two largest units that matter: "3 days 4 h", "2 h 10 min", "45 s". */
export function formatSpan(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  if (days >= 1) return hours > 0 && days < 10 ? `${days} ${days === 1 ? 'day' : 'days'} ${hours} h` : `${days} ${days === 1 ? 'day' : 'days'}`;
  if (hours >= 1) return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  if (minutes >= 1) return `${minutes} min`;
  return `${s} s`;
}

/** How long until a deadline: "in 3 days 4 h", or "passed". */
export const untilText = (deadline: number, nowSeconds: number): string =>
  deadline <= nowSeconds ? 'passed' : `in ${formatSpan(deadline - nowSeconds)}`;
