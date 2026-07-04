/**
 * Computes the delay (ms) before the next retry attempt, given a retry
 * policy and the attempt number that just failed (1-indexed: the first
 * execution is attempt 1, so this is called to schedule attempt 2, 3, ...).
 *
 * - fixed:       delay = base_delay_ms
 * - linear:      delay = base_delay_ms * attempt_number
 * - exponential: delay = base_delay_ms * 2^(attempt_number - 1)
 *
 * All strategies are capped at max_delay_ms, and a small jitter (+/-10%) is
 * added to exponential backoff to avoid a thundering herd of retries all
 * firing at the exact same millisecond after a shared dependency recovers.
 */
function computeRetryDelayMs(policy, attemptNumber) {
  const { strategy, base_delay_ms: base, max_delay_ms: max } = policy;
  let delay;

  switch (strategy) {
    case 'fixed':
      delay = base;
      break;
    case 'linear':
      delay = base * attemptNumber;
      break;
    case 'exponential': {
      const raw = base * Math.pow(2, attemptNumber - 1);
      const jitter = raw * (0.9 + Math.random() * 0.2); // +/-10%
      delay = jitter;
      break;
    }
    default:
      throw new Error(`Unknown retry strategy: ${strategy}`);
  }

  return Math.min(Math.round(delay), max);
}

function nextRunAtFromDelay(delayMs, from = new Date()) {
  return new Date(from.getTime() + delayMs).toISOString();
}

module.exports = { computeRetryDelayMs, nextRunAtFromDelay };
