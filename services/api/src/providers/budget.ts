import { UpstreamError } from '../errors';

const WINDOW_MS = 60_000;

// Thrown by a provider when its outbound budget is used up; callers treat it as an upstream failure.
export class BudgetExceededError extends UpstreamError {}

export type RateBudget = ReturnType<typeof createRateBudget>;

// Outbound requests per upstream, counted before each call over a sliding 60 s window.
// Refuses at once when used up (no waiting); one budget per process.
export function createRateBudget(opts: { perMinute: number; now?: () => number }) {
  const now = opts.now ?? Date.now;
  const taken: number[] = [];

  function prune(at: number) {
    while (taken.length > 0 && taken[0] <= at - WINDOW_MS) taken.shift();
  }

  return {
    tryTake(): boolean {
      const at = now();
      prune(at);
      if (taken.length >= opts.perMinute) return false;
      taken.push(at);
      return true;
    },
    used(): number {
      prune(now());
      return taken.length;
    },
  };
}
