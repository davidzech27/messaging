import type { Ms } from '@bxs/contract';

const DAY = 24 * 60 * 60_000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** `9:05 AM` */
function clock(t: Date): string {
  const h = t.getHours();
  return `${h % 12 || 12}:${String(t.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Whole calendar days from `t` to `now` (0 = today, 1 = yesterday), unaffected by daylight saving. */
function daysAgo(t: Date, now: Ms): number {
  const n = new Date(now);
  return Math.round((Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) - Date.UTC(t.getFullYear(), t.getMonth(), t.getDate())) / DAY);
}

/** List time: `10:29 AM` today, `Yesterday`, `Sunday` within the week, `11/17/26` before that. */
export function listTime(ts: Ms, now: Ms): string {
  const t = new Date(ts);
  const ago = daysAgo(t, now);
  if (ago <= 0) return clock(t);
  if (ago === 1) return 'Yesterday';
  if (ago < 7) return WEEKDAYS[t.getDay()]!;
  return `${t.getMonth() + 1}/${t.getDate()}/${String(t.getFullYear() % 100).padStart(2, '0')}`;
}

/** Thread time: `2:05 PM` today, `Tue 2:05 PM` this week, `12 Mar 2:05 PM` before that. */
export function clockTime(ts: Ms, now: Ms): string {
  const t = new Date(ts);
  const ago = daysAgo(t, now);
  if (ago <= 0) return clock(t);
  if (ago < 7) return `${DAYS[t.getDay()]} ${clock(t)}`;
  const date = `${t.getDate()} ${MONTHS[t.getMonth()]}`;
  return `${Math.abs(now - ts) < 300 * DAY ? date : `${date} ${t.getFullYear()}`} ${clock(t)}`;
}
