import type { Ms } from '@bxs/contract';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function dayMonth(t: Date, now: Ms): string {
  const s = `${t.getDate()} ${MONTHS[t.getMonth()]}`;
  return Math.abs(now - t.getTime()) < 300 * DAY ? s : `${s} ${t.getFullYear()}`;
}

/** List time: `now`, `5m`, `3h`, `Tue`, `12 Mar`. Symmetric, so it also reads a snooze-until time. */
export function relTime(ts: Ms, now: Ms): string {
  const d = Math.abs(now - ts);
  if (d < MINUTE) return 'now';
  if (d < HOUR) return `${Math.floor(d / MINUTE)}m`;
  if (d < DAY) return `${Math.floor(d / HOUR)}h`;
  const t = new Date(ts);
  return d < 7 * DAY ? DAYS[t.getDay()]! : dayMonth(t, now);
}

/** Thread time: `14:05` today, `Tue 14:05` this week, `12 Mar 14:05` before that. */
export function clockTime(ts: Ms, now: Ms): string {
  const t = new Date(ts);
  const clock = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  if (t.toDateString() === new Date(now).toDateString()) return clock;
  return `${Math.abs(now - ts) < 7 * DAY ? DAYS[t.getDay()] : dayMonth(t, now)} ${clock}`;
}
