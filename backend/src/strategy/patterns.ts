import type { Candle, PatternResult } from '../types.js';

function sma(values: number[], period: number): number[] {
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

function rsi(closes: number[], period = 14): number[] {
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

/**
 * Detects a small, deliberately simple set of patterns: SMA(10/30)
 * crossovers and an RSI oversold-recovery. This is meant as a legible
 * starting point, not a serious signal generator - the idea is you replace
 * or extend this once you have a feel for how it behaves against real data,
 * not that these particular indicators are known to be profitable.
 */
export function detectPattern(candles: Candle[]): PatternResult {
  if (candles.length < 31) {
    return { type: 'none', strength: 0, detail: 'Not enough history yet (need 31+ daily candles).' };
  }
  const closes = candles.map((c) => c.close);
  const fast = sma(closes, 10);
  const slow = sma(closes, 30);
  const r = rsi(closes, 14);

  const last = closes.length - 1;
  const prevFast = fast[last - 1];
  const prevSlow = slow[last - 1];
  const curFast = fast[last];
  const curSlow = slow[last];

  if (Number.isFinite(prevFast) && Number.isFinite(prevSlow)) {
    if (prevFast <= prevSlow && curFast > curSlow) {
      const strength = Math.min(1, (curFast - curSlow) / curSlow / 0.01);
      return { type: 'golden_cross', strength: Math.max(0.3, strength), detail: 'SMA10 crossed above SMA30' };
    }
    if (prevFast >= prevSlow && curFast < curSlow) {
      const strength = Math.min(1, (curSlow - curFast) / curSlow / 0.01);
      return { type: 'death_cross', strength: Math.max(0.3, strength), detail: 'SMA10 crossed below SMA30' };
    }
  }

  const curRsi = r[last];
  const prevRsi = r[last - 1];
  if (Number.isFinite(curRsi) && Number.isFinite(prevRsi)) {
    if (prevRsi < 30 && curRsi >= 30) {
      return { type: 'rsi_oversold_recovery', strength: 0.5, detail: `RSI recovered through 30 (now ${curRsi.toFixed(1)})` };
    }
    if (curRsi > 70) {
      return { type: 'rsi_overbought', strength: 0.5, detail: `RSI overbought (${curRsi.toFixed(1)})` };
    }
  }

  return { type: 'none', strength: 0, detail: 'No pattern triggered this cycle.' };
}
