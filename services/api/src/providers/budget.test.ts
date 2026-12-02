import { describe, expect, it } from 'vitest';
import { UpstreamError } from '../errors';
import { BudgetExceededError, createRateBudget } from './budget';

describe('createRateBudget', () => {
  it('allows perMinute takes in 60 s, then again once the first take leaves the window', () => {
    let now = 0;
    const budget = createRateBudget({ perMinute: 3, now: () => now });
    expect([budget.tryTake(), budget.tryTake()]).toEqual([true, true]);
    now = 10_000;
    expect(budget.tryTake()).toBe(true);
    expect(budget.used()).toBe(3);
    expect(budget.tryTake()).toBe(false);
    expect(budget.used()).toBe(3);
    now = 59_999;
    expect(budget.tryTake()).toBe(false);
    now = 60_000;
    expect(budget.used()).toBe(1);
    expect(budget.tryTake()).toBe(true);
    expect(budget.tryTake()).toBe(true);
    expect(budget.tryTake()).toBe(false);
    now = 70_000;
    expect(budget.used()).toBe(2);
  });
  it('BudgetExceededError is an UpstreamError', () => {
    const err = new BudgetExceededError('used', 'alpaca');
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.provider).toBe('alpaca');
  });
});
