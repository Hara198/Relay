const { computeRetryDelayMs, nextRunAtFromDelay } = require('../server/utils/retryStrategy');

describe('retryStrategy', () => {
  test('fixed strategy always returns base_delay_ms regardless of attempt number', () => {
    const policy = { strategy: 'fixed', base_delay_ms: 2000, max_delay_ms: 60000 };
    expect(computeRetryDelayMs(policy, 1)).toBe(2000);
    expect(computeRetryDelayMs(policy, 5)).toBe(2000);
  });

  test('linear strategy scales delay linearly with attempt number', () => {
    const policy = { strategy: 'linear', base_delay_ms: 1000, max_delay_ms: 60000 };
    expect(computeRetryDelayMs(policy, 1)).toBe(1000);
    expect(computeRetryDelayMs(policy, 3)).toBe(3000);
    expect(computeRetryDelayMs(policy, 5)).toBe(5000);
  });

  test('exponential strategy doubles per attempt (within jitter tolerance)', () => {
    const policy = { strategy: 'exponential', base_delay_ms: 1000, max_delay_ms: 1000000 };
    // attempt 1: ~1000, attempt 2: ~2000, attempt 3: ~4000 (+/-10% jitter)
    expect(computeRetryDelayMs(policy, 1)).toBeGreaterThanOrEqual(900);
    expect(computeRetryDelayMs(policy, 1)).toBeLessThanOrEqual(1100);

    const attempt3 = computeRetryDelayMs(policy, 3);
    expect(attempt3).toBeGreaterThanOrEqual(3600);
    expect(attempt3).toBeLessThanOrEqual(4400);
  });

  test('all strategies are capped at max_delay_ms', () => {
    const policy = { strategy: 'exponential', base_delay_ms: 1000, max_delay_ms: 5000 };
    const delay = computeRetryDelayMs(policy, 10); // would be huge uncapped
    expect(delay).toBeLessThanOrEqual(5000);
  });

  test('unknown strategy throws', () => {
    const policy = { strategy: 'bogus', base_delay_ms: 1000, max_delay_ms: 5000 };
    expect(() => computeRetryDelayMs(policy, 1)).toThrow(/Unknown retry strategy/);
  });

  test('nextRunAtFromDelay adds delay to the given timestamp', () => {
    const from = new Date('2026-01-01T00:00:00.000Z');
    const result = nextRunAtFromDelay(5000, from);
    expect(result).toBe('2026-01-01T00:00:05.000Z');
  });
});
