import { describe, expect, test } from 'bun:test';
import { ago, clock, separator } from '../src/time.ts';

// A Wednesday, mid-afternoon, local time.
const now = new Date(2026, 2, 18, 15, 30).getTime();
const at = (...a: [number, number, number, number, number]): number => new Date(...a).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('ago', () => {
  test('now, minutes, hours, days, weeks, years: always the largest whole unit', () => {
    expect(ago(now, now)).toBe('now');
    expect(ago(now - 59_999, now)).toBe('now');
    expect(ago(now - MIN, now)).toBe('1m');
    expect(ago(now - 59 * MIN, now)).toBe('59m');
    expect(ago(now - 4 * HOUR, now)).toBe('4h');
    expect(ago(now - 23 * HOUR, now)).toBe('23h');
    expect(ago(now - DAY, now)).toBe('1d');
    expect(ago(now - 6 * DAY, now)).toBe('6d');
    expect(ago(now - 7 * DAY, now)).toBe('1w');
    expect(ago(now - 51 * 7 * DAY, now)).toBe('51w');
    expect(ago(now - 52 * 7 * DAY, now)).toBe('1y');
    expect(ago(now - 3 * 365 * DAY, now)).toBe('3y');
  });
  test('a clock that runs slightly ahead never shows a negative time', () => {
    expect(ago(now + 5000, now)).toBe('now');
  });
});

describe('clock', () => {
  test('12-hour, no leading zero', () => {
    expect(clock(at(2026, 2, 18, 9, 5))).toBe('9:05 AM');
    expect(clock(at(2026, 2, 18, 0, 5))).toBe('12:05 AM');
    expect(clock(at(2026, 2, 18, 12, 0))).toBe('12:00 PM');
    expect(clock(at(2026, 2, 18, 23, 59))).toBe('11:59 PM');
  });
});

describe('separator', () => {
  test('today: the time alone', () => {
    expect(separator(at(2026, 2, 18, 9, 5), now)).toBe('9:05 AM');
  });
  test('this week: weekday and time, by calendar day', () => {
    expect(separator(at(2026, 2, 17, 23, 59), now)).toBe('Tue 11:59 PM');
    expect(separator(at(2026, 2, 12, 8, 0), now)).toBe('Thu 8:00 AM');
  });
  test('before that: the full date', () => {
    expect(separator(at(2026, 2, 11, 15, 41), now)).toBe('Mar 11, 2026, 3:41 PM');
    expect(separator(at(2024, 11, 31, 8, 0), now)).toBe('Dec 31, 2024, 8:00 AM');
  });
});
