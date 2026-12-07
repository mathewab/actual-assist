import { describe, expect, it } from 'vitest';
import { getSyncHealth } from '../../../src/api/syncHealth.js';

describe('standalone sync freshness', () => {
  const now = new Date('2026-12-07T12:00:00Z').getTime();

  it('distinguishes never, fresh and expired success records', () => {
    expect(getSyncHealth(null, 180, now)).toBe('never-synced');
    expect(getSyncHealth(new Date('2026-12-07T09:01:00Z'), 180, now)).toBe('fresh');
    expect(getSyncHealth(new Date('2026-12-07T09:00:00Z'), 180, now)).toBe('stale');
  });

  it('fails closed if the recorded date is invalid or in the future', () => {
    expect(getSyncHealth(new Date('invalid'), 180, now)).toBe('stale');
    expect(getSyncHealth(new Date(now + 1000), 180, now)).toBe('stale');
  });
});
