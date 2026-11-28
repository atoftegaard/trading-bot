import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syntheticCandles } from './marketData.js';

describe('syntheticCandles', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('gives the same price for the same calendar bar even when real time passes between requests', () => {
    // Regression test for the deeper version of the same bug: even with
    // matching (symbol, interval), the walk used to regenerate fresh from
    // "now" on every single call - so if any real time passed between two
    // requests (e.g. a user fetches a comparison, waits a bit, then shows
    // it on a chart that reloads its candles), a bar that was "5 bars back
    // from now" at the first request became "6 bars back from now" at the
    // second, and since price was a function of *distance from now* rather
    // than a fixed history, that bar's price silently changed. Extending a
    // cached series forward (see syntheticCandles' doc comment) fixes this
    // by construction - a bar's price is set once, when first generated,
    // and never recomputed.
    vi.setSystemTime(new Date('2026-08-17T10:00:00.000Z'));
    const first = syntheticCandles('GBPUSD', 20, 900); // 15m bars

    vi.setSystemTime(new Date('2026-08-17T10:47:00.000Z')); // a few bars later
    const second = syntheticCandles('GBPUSD', 20, 900);

    const byTime = new Map(first.map((c) => [c.time, c]));
    let overlapChecked = 0;
    for (const c of second) {
      const match = byTime.get(c.time);
      if (!match) continue; // bars only in `second` because time moved on - nothing to compare
      expect(match).toEqual(c);
      overlapChecked++;
    }
    expect(overlapChecked).toBeGreaterThan(0); // sanity - the two windows must actually overlap
  });

  it('gives the same price for the same calendar bar regardless of how many bars were requested', () => {
    // Regression test for a real bug: a chart showing "1W" of history and a
    // strategy comparison run against "1D" each fetched candles for the
    // same symbol/interval but a different count, and since the walk used
    // to start fresh from whatever the "oldest" bar of that specific
    // request was, the two fetches disagreed about what a given day's
    // price actually was - pdh()/pdl() lines didn't match the candles they
    // were drawn against.
    const wide = syntheticCandles('EURUSD', 672, 900); // 1W at 15m
    const narrow = syntheticCandles('EURUSD', 96, 900); // 1D at 15m

    const byTime = new Map(wide.map((c) => [c.time, c]));
    let checked = 0;
    for (const c of narrow) {
      const match = byTime.get(c.time);
      expect(match).toBeDefined();
      expect(match).toEqual(c);
      checked++;
    }
    expect(checked).toBe(narrow.length);
  });

  it('still returns exactly `count` candles, most recent last', () => {
    const candles = syntheticCandles('AAPL', 50, 60);
    expect(candles).toHaveLength(50);
    const times = candles.map((c) => new Date(c.time).getTime());
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
  });
});
