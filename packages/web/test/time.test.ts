import { describe, expect, test } from 'bun:test';
import { clockTime, relTime } from '../src/time.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// A Wednesday, mid-afternoon, local time.
const now = new Date(2026, 2, 18, 15, 30).getTime();

describe('relTime', () => {
  test('now, minutes, hours', () => {
    expect(relTime(now, now)).toBe('now');
    expect(relTime(now - 59_999, now)).toBe('now');
    expect(relTime(now - MIN, now)).toBe('1m');
    expect(relTime(now - 59 * MIN, now)).toBe('59m');
    expect(relTime(now - HOUR, now)).toBe('1h');
    expect(relTime(now - 23 * HOUR, now)).toBe('23h');
  });
  test('weekday within a week', () => {
    expect(relTime(now - DAY, now)).toBe('Tue');
    expect(relTime(now - 6 * DAY, now)).toBe('Thu');
  });
  test('day and month beyond a week', () => {
    expect(relTime(now - 7 * DAY, now)).toBe('11 Mar');
    expect(relTime(new Date(2026, 0, 2, 9).getTime(), now)).toBe('2 Jan');
  });
  test('the year once the date alone would mislead', () => {
    expect(relTime(new Date(2025, 2, 12, 9).getTime(), now)).toBe('12 Mar 2025');
  });
});

describe('clockTime', () => {
  test('today: the clock alone', () => {
    expect(clockTime(new Date(2026, 2, 18, 9, 5).getTime(), now)).toBe('09:05');
  });
  test('this week: weekday and clock', () => {
    expect(clockTime(new Date(2026, 2, 17, 23, 59).getTime(), now)).toBe('Tue 23:59');
  });
  test('earlier: date and clock', () => {
    expect(clockTime(new Date(2026, 1, 3, 14, 0).getTime(), now)).toBe('3 Feb 14:00');
    expect(clockTime(new Date(2024, 11, 31, 8, 0).getTime(), now)).toBe('31 Dec 2024 08:00');
  });
});
