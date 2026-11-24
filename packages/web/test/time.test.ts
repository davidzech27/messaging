import { describe, expect, test } from 'bun:test';
import { clockTime, listTime } from '../src/time.ts';

// A Wednesday, mid-afternoon, local time.
const now = new Date(2026, 2, 18, 15, 30).getTime();
const at = (...a: [number, number, number, number, number]): number => new Date(...a).getTime();

describe('listTime', () => {
  test('today: the clock, 12-hour', () => {
    expect(listTime(now, now)).toBe('3:30 PM');
    expect(listTime(at(2026, 2, 18, 10, 29), now)).toBe('10:29 AM');
    expect(listTime(at(2026, 2, 18, 0, 5), now)).toBe('12:05 AM');
    expect(listTime(at(2026, 2, 18, 12, 0), now)).toBe('12:00 PM');
  });
  test('yesterday is by calendar day, not by 24 hours', () => {
    expect(listTime(at(2026, 2, 17, 23, 59), now)).toBe('Yesterday');
    expect(listTime(at(2026, 2, 17, 0, 1), now)).toBe('Yesterday');
  });
  test('weekday within the week', () => {
    expect(listTime(at(2026, 2, 16, 9, 0), now)).toBe('Monday');
    expect(listTime(at(2026, 2, 12, 9, 0), now)).toBe('Thursday');
  });
  test('short date before that', () => {
    expect(listTime(at(2026, 2, 11, 9, 0), now)).toBe('3/11/26');
    expect(listTime(at(2025, 10, 7, 9, 0), now)).toBe('11/7/25');
  });
});

describe('clockTime', () => {
  test('today: the clock alone', () => {
    expect(clockTime(at(2026, 2, 18, 9, 5), now)).toBe('9:05 AM');
  });
  test('this week: weekday and clock', () => {
    expect(clockTime(at(2026, 2, 17, 23, 59), now)).toBe('Tue 11:59 PM');
  });
  test('earlier: date and clock', () => {
    expect(clockTime(at(2026, 1, 3, 14, 0), now)).toBe('3 Feb 2:00 PM');
    expect(clockTime(at(2024, 11, 31, 8, 0), now)).toBe('31 Dec 2024 8:00 AM');
  });
});
