// Shared technical-indicator math, each a pure function producing a
// full-length array aligned to its input (NaN before there's enough history
// for that bar). Used by expressionLanguage.ts, which every strategy - the
// original 7 seeded ones and anything user-defined - compiles down to.
import type { Candle } from '../types.js';

export function sma(values: number[], period: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) {
      out.push(NaN);
      continue;
    }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += values[j];
    out.push(sum / period);
  }
  return out;
}

export function ema(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = 0;
  for (let i = 0; i < period; i++) prev += values[i];
  prev /= period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rsi(closes: number[], period = 14): number[] {
  const out: number[] = new Array(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function stddev(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += values[j];
    const mean = sum / period;
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) variance += (values[j] - mean) ** 2;
    out[i] = Math.sqrt(variance / period);
  }
  return out;
}

/** MACD line = ema(fast) - ema(slow), elementwise. */
export function macdLine(closes: number[], fast: number, slow: number): number[] {
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  return closes.map((_, i) => (Number.isFinite(emaFast[i]) && Number.isFinite(emaSlow[i]) ? emaFast[i] - emaSlow[i] : NaN));
}

/** MACD signal line = ema(signalPeriod) of the MACD line, aligned back to the original closes array. */
export function macdSignal(closes: number[], fast: number, slow: number, signalPeriod: number): number[] {
  const line = macdLine(closes, fast, slow);
  const firstValid = line.findIndex((v) => Number.isFinite(v));
  const out: number[] = new Array(line.length).fill(NaN);
  if (firstValid === -1) return out;
  const signalTail = ema(line.slice(firstValid), signalPeriod);
  for (let i = 0; i < signalTail.length; i++) out[firstValid + i] = signalTail[i];
  return out;
}

export function bollingerUpper(closes: number[], period: number, k: number): number[] {
  const middle = sma(closes, period);
  const sd = stddev(closes, period);
  return closes.map((_, i) => (Number.isFinite(middle[i]) && Number.isFinite(sd[i]) ? middle[i] + k * sd[i] : NaN));
}

export function bollingerLower(closes: number[], period: number, k: number): number[] {
  const middle = sma(closes, period);
  const sd = stddev(closes, period);
  return closes.map((_, i) => (Number.isFinite(middle[i]) && Number.isFinite(sd[i]) ? middle[i] - k * sd[i] : NaN));
}

/** Highest high over the `period` bars strictly before each bar (excludes the bar itself). */
export function donchianHigh(highs: number[], period: number): number[] {
  const out: number[] = new Array(highs.length).fill(NaN);
  for (let i = period; i < highs.length; i++) {
    out[i] = Math.max(...highs.slice(i - period, i));
  }
  return out;
}

/** Lowest low over the `period` bars strictly before each bar (excludes the bar itself). */
export function donchianLow(lows: number[], period: number): number[] {
  const out: number[] = new Array(lows.length).fill(NaN);
  for (let i = period; i < lows.length; i++) {
    out[i] = Math.min(...lows.slice(i - period, i));
  }
  return out;
}

function dateKey(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * For each bar, the high (or low) of the most recently *completed* calendar
 * day before it - the classic day-trading "PDH/PDL" reference level. NaN
 * until there's a distinct completed previous day in the series (e.g. the
 * very first day of history, or coarse 1D/1W candles where "a day" isn't
 * meaningful) - pair with donchianHigh/donchianLow via coalesce() in an
 * expression for a rolling-window fallback in that case.
 */
function previousDayExtreme(candles: Candle[], field: 'high' | 'low'): number[] {
  const out: number[] = new Array(candles.length).fill(NaN);
  let currentDay = '';
  let currentHigh = -Infinity;
  let currentLow = Infinity;
  let prevDayHigh = NaN;
  let prevDayLow = NaN;
  for (let i = 0; i < candles.length; i++) {
    const day = dateKey(candles[i].time);
    if (day !== currentDay) {
      if (currentDay !== '') {
        prevDayHigh = currentHigh;
        prevDayLow = currentLow;
      }
      currentDay = day;
      currentHigh = -Infinity;
      currentLow = Infinity;
    }
    out[i] = field === 'high' ? prevDayHigh : prevDayLow;
    currentHigh = Math.max(currentHigh, candles[i].high);
    currentLow = Math.min(currentLow, candles[i].low);
  }
  return out;
}

export function previousDayHigh(candles: Candle[]): number[] {
  return previousDayExtreme(candles, 'high');
}

export function previousDayLow(candles: Candle[]): number[] {
  return previousDayExtreme(candles, 'low');
}
