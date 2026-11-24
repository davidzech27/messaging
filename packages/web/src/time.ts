import type { Ms } from '@bxs/contract';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** `9:05 AM` */
export function clock(ts: Ms): string {
  const t = new Date(ts);
  const h = t.getHours();
  return `${h % 12 || 12}:${String(t.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Whole calendar days from `t` to `now` (0 = today, 1 = yesterday), unaffected by daylight saving. */
function daysAgo(t: Date, now: Ms): number {
  const n = new Date(now);
  return Math.round((Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) - Date.UTC(t.getFullYear(), t.getMonth(), t.getDate())) / DAY);
}

/** List time, relative, because the exact time is in the thread: `now`, `5m`, `4h`, `3d`, `2w`, `1y`. */
export function ago(ts: Ms, now: Ms): string {
  const d = Math.max(0, now - ts);
  if (d < MINUTE) return 'now';
  if (d < HOUR) return `${Math.floor(d / MINUTE)}m`;
  if (d < DAY) return `${Math.floor(d / HOUR)}h`;
  if (d < WEEK) return `${Math.floor(d / DAY)}d`;
  if (d < 52 * WEEK) return `${Math.floor(d / WEEK)}w`;
  return `${Math.floor(d / (52 * WEEK))}y`;
}

/** The line between series: `2:48 PM` today, `Tue 2:48 PM` this week, `Oct 26, 2026, 3:41 PM` before that. */
export function separator(ts: Ms, now: Ms): string {
  const t = new Date(ts);
  const days = daysAgo(t, now);
  if (days <= 0) return clock(ts);
  if (days < 7) return `${DAYS[t.getDay()]} ${clock(ts)}`;
  return `${MONTHS[t.getMonth()]} ${t.getDate()}, ${t.getFullYear()}, ${clock(ts)}`;
}
