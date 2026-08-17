import { describe, expect, it } from 'vitest';
import { getStrategyById } from './patterns.js';
import type { Candle } from '../types.js';

const box = getStrategyById('box_breakout');

function candle(time: string, close: number, high = close, low = close): Candle {
  return { time, open: close, high, low, close, volume: 0 };
}

// Previous day (2026-08-01) sets PDH=110 / PDL=90.
const previousDay: Candle[] = [
  candle('2026-08-01T09:00:00.000Z', 100, 105, 95),
  candle('2026-08-01T10:00:00.000Z', 105, 110, 90),
  candle('2026-08-01T11:00:00.000Z', 100, 100, 98)
];

describe('box breakout strategy', () => {
  it('reports not-enough-history with fewer than 2 candles', () => {
    expect(box.detect([candle('2026-08-01T09:00:00.000Z', 100)]).type).toBe('none');
  });

  it('stays flat (none) while price is inside the box', () => {
    const result = box.detect([...previousDay, candle('2026-08-02T09:00:00.000Z', 100)]);
    expect(result.direction).toBe(0);
    expect(result.type).toBe('none');
  });

  it('signals a breakout up when the close breaks above the previous day high', () => {
    const result = box.detect([...previousDay, candle('2026-08-02T09:00:00.000Z', 115)]);
    expect(result.direction).toBe(1);
    expect(result.type).toBe('box_breakout_up');
  });

  it('signals a breakout down when the close breaks below the previous day low', () => {
    const result = box.detect([...previousDay, candle('2026-08-02T09:00:00.000Z', 80)]);
    expect(result.direction).toBe(-1);
    expect(result.type).toBe('box_breakout_down');
  });

  it('fades back down after a failed breakout closes back inside the box', () => {
    const result = box.detect([
      ...previousDay,
      candle('2026-08-02T09:00:00.000Z', 115), // pokes above PDH
      candle('2026-08-02T10:00:00.000Z', 105) // closes back inside
    ]);
    expect(result.direction).toBe(-1);
    expect(result.type).toBe('box_trap_fade_down');
  });

  it('fades back up after a failed breakdown closes back inside the box', () => {
    const result = box.detect([
      ...previousDay,
      candle('2026-08-02T09:00:00.000Z', 80), // pokes below PDL
      candle('2026-08-02T10:00:00.000Z', 95) // closes back inside
    ]);
    expect(result.direction).toBe(1);
    expect(result.type).toBe('box_trap_fade_up');
  });

  it('does not treat a confirmed multi-bar breakout pullback as an instant trap fade', () => {
    // Breaks out, holds for a 2nd confirming bar, then pulls back to 108.
    // This should be recognized as a real "confirmed breakout gave back"
    // exit, not misclassified as the narrow one-bar trap-fade shape (which
    // requires the box to have been intact two bars ago, not mid-rally).
    const result = box.detect([
      ...previousDay,
      candle('2026-08-02T09:00:00.000Z', 112), // breaks out
      candle('2026-08-02T10:00:00.000Z', 120), // confirms (2nd consecutive bar above top)
      candle('2026-08-02T11:00:00.000Z', 108) // gives back below top
    ]);
    expect(result.type).not.toBe('box_trap_fade_down');
    expect(result.direction).toBe(-1);
    expect(result.type).toBe('box_giveback_down');
  });

  it('does not exit a confirmed breakout while it is still extending above the top', () => {
    const result = box.detect([
      ...previousDay,
      candle('2026-08-02T09:00:00.000Z', 112), // breaks out
      candle('2026-08-02T10:00:00.000Z', 120) // still above top - no exit yet
    ]);
    expect(result.direction).toBe(1);
    expect(result.type).toBe('box_breakout_up');
  });

  it('falls back to a rolling-window box when there is no distinct previous day', () => {
    const sameDay: Candle[] = [];
    for (let i = 0; i < 20; i++) {
      sameDay.push(candle(`2026-08-01T09:${String(i).padStart(2, '0')}:00.000Z`, 100, 105, 95));
    }
    sameDay.push(candle('2026-08-01T09:25:00.000Z', 110)); // breaks above the 20-bar high of 105
    const result = box.detect(sameDay);
    expect(result.direction).toBe(1);
    expect(result.type).toBe('box_breakout_up');
  });
});
