import { describe, expect, it } from 'vitest';
import { compileExpression, parseExpression, ExpressionError } from './expressionLanguage.js';
import type { Candle } from '../types.js';

function candle(close: number, time = '2026-08-01T00:00:00.000Z'): Candle {
  return { time, open: close, high: close, low: close, close, volume: 0 };
}

describe('parseExpression', () => {
  it('rejects an unknown function', () => {
    expect(() => parseExpression('foo(3) > 1')).toThrow(ExpressionError);
    expect(() => parseExpression('foo(3) > 1')).toThrow(/Unknown function 'foo'/);
  });

  it('rejects a non-literal function argument', () => {
    expect(() => parseExpression('sma(rsi(5)) > 1')).toThrow(/must be plain numbers/);
  });

  it('rejects the wrong argument count', () => {
    expect(() => parseExpression('sma(1, 2) > 1')).toThrow(/takes 1 argument/);
  });

  it('rejects an unknown bare identifier', () => {
    expect(() => parseExpression('foo > 1')).toThrow(/Unknown identifier 'foo'/);
  });

  it('rejects a missing comparator', () => {
    expect(() => parseExpression('close 1')).toThrow(ExpressionError);
  });

  it('rejects an unmatched paren', () => {
    expect(() => parseExpression('close > sma(3')).toThrow(ExpressionError);
  });

  it('parses arithmetic between indicators', () => {
    expect(() => parseExpression('close > sma(20) + 5 * 2')).not.toThrow();
  });
});

describe('compileExpression - detect()', () => {
  it('reports not-enough-history before the required warmup', () => {
    const { detect } = compileExpression('sma(5) crosses_above sma(10)', 'sma(5) crosses_below sma(10)');
    const result = detect([candle(10), candle(10)]);
    expect(result.direction).toBe(0);
    expect(result.type).toBe('none');
  });

  it('fires an entry signal exactly on the bar sma(2) crosses above sma(3)', () => {
    const { detect } = compileExpression('sma(2) crosses_above sma(3)', 'sma(2) crosses_below sma(3)');
    const closes = [10, 10, 10, 10, 20];
    // Not crossed yet through the first 4 bars (sma2 == sma3 == 10 at both i=2 and i=3).
    const notYet = detect(closes.slice(0, 4).map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`)));
    expect(notYet.direction).toBe(0);
    // Crosses on the 5th bar (sma2=15 > sma3=13.33).
    const crossed = detect(closes.map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`)));
    expect(crossed.direction).toBe(1);
    expect(crossed.type).toBe('custom_expression_entry');
  });

  it('fires an exit signal when the exit expression matches', () => {
    const { detect } = compileExpression('close > 1000', 'sma(2) crosses_below sma(3)');
    const closes = [20, 20, 20, 20, 10];
    const result = detect(closes.map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`)));
    expect(result.direction).toBe(-1);
    expect(result.type).toBe('custom_expression_exit');
  });

  it('respects and/or precedence (and binds tighter than or)', () => {
    // close(5) > 10 is false; close(5) < 10 and close(5) > 0 is true -> or(false, true) = true.
    const { detect } = compileExpression('close > 10 or close < 10 and close > 0', 'close < 0');
    const result = detect([candle(5)]);
    expect(result.direction).toBe(1);
  });

  it('supports parenthesized boolean grouping', () => {
    // (close < 3 or close > 7) and close != 5 in spirit - here close=8: (8<3 or 8>7)=true, and 8>6=true.
    const { detect } = compileExpression('(close < 3 or close > 7) and close > 6', 'close < 0');
    const result = detect([candle(8)]);
    expect(result.direction).toBe(1);
  });

  it('never signals when neither indicator has enough warmup (NaN comparisons are false)', () => {
    const { detect } = compileExpression('rsi(14) < 30', 'rsi(14) > 70');
    const result = detect([candle(10), candle(9), candle(8)]);
    expect(result.direction).toBe(0);
  });

  it('supports bar-offset price references like close[-1]', () => {
    const { detect } = compileExpression('close > close[-1] and close[-1] > close[-2]', 'close < 0');
    const closes = [10, 11, 12]; // strictly rising for 3 bars
    const result = detect(closes.map((c, i) => candle(c, `2026-08-01T0${i}:00:00.000Z`)));
    expect(result.direction).toBe(1);
  });

  it('treats an out-of-range offset as NaN (no signal), not a crash', () => {
    const { detect } = compileExpression('close[-5] > 0', 'close < 0');
    const result = detect([candle(10), candle(11)]);
    expect(result.direction).toBe(0);
  });

  function dayCandle(day: string, hour: string, close: number): Candle {
    return { time: `2026-08-${day}T${hour}:00:00.000Z`, open: close, high: close, low: close, close, volume: 0 };
  }

  it('pdh()/pdl() reference the previous completed calendar day only', () => {
    const { detect } = compileExpression('close > pdh()', 'close < pdl()');
    const candles = [
      dayCandle('01', '09', 100),
      dayCandle('01', '10', 110), // day 1 high = 110
      dayCandle('01', '11', 90), // day 1 low = 90
      dayCandle('02', '09', 111) // day 2, breaks above day 1's high
    ];
    const result = detect(candles);
    expect(result.direction).toBe(1);
  });

  it('collects deduped indicator refs from both expressions, classified as overlay or oscillator', () => {
    const { indicatorRefs } = compileExpression(
      'sma(10) crosses_above sma(30) and rsi(14) < 70',
      'close < pdl() or macd_line(12,26) < macd_signal(12,26,9)'
    );
    const byKey = Object.fromEntries(indicatorRefs.map((r) => [`${r.name}(${r.args.join(',')})`, r.kind]));
    expect(byKey).toEqual({
      'sma(10)': 'overlay',
      'sma(30)': 'overlay',
      'rsi(14)': 'oscillator',
      'pdl()': 'overlay',
      'macd_line(12,26)': 'oscillator',
      'macd_signal(12,26,9)': 'oscillator'
    });
  });

  it('dedupes an indicator referenced in both entry and exit into a single ref', () => {
    const { indicatorRefs } = compileExpression('sma(10) crosses_above sma(30)', 'sma(10) crosses_below sma(30)');
    expect(indicatorRefs).toHaveLength(2);
  });

  it('coalesce() falls back to the second argument when the first is NaN', () => {
    // pdh() is NaN on the very first day (no completed previous day yet) -
    // coalesce should fall back to a plain number in that case.
    const { detect } = compileExpression('close > coalesce(pdh(), 50)', 'close < 0');
    const result = detect([dayCandle('01', '09', 100), dayCandle('01', '10', 60)]);
    expect(result.direction).toBe(1);
  });
});
