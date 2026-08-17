// Pattern-matching strategies: several independent, selectable technical
// analysis approaches, each a pure function from candle history to a
// PatternResult. The active one is picked at runtime (store.getActiveStrategyId,
// exposed via GET/POST /api/strategy) and fed into signalEngine.combineSignal
// alongside the news signal - swapping strategies never touches the weekly
// recalibration loop (strategy/recalibration.ts), since that only tunes how
// much to trust "the pattern signal" vs "the news signal" using whatever
// direction/strength a strategy produced at the time, not the strategy's
// internal logic. None of these are known to be profitable - same caveat
// as the original single strategy this replaced.
import type { Candle, PatternResult, PatternSignalType, PatternStrategyId } from '../types.js';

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

function ema(values: number[], period: number): number[] {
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

function stddev(values: number[], period: number): number[] {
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

function none(detail: string): PatternResult {
  return { type: 'none', direction: 0, strength: 0, detail };
}

function signal(type: PatternSignalType, direction: -1 | 1, strength: number, detail: string): PatternResult {
  return { type, direction, strength: Math.max(0.3, Math.min(1, strength)), detail };
}

/** Golden/death cross between the 10-day and 30-day simple moving averages. */
function detectSmaCrossover(candles: Candle[]): PatternResult {
  if (candles.length < 31) return none('Not enough history yet (need 31+ candles).');
  const closes = candles.map((c) => c.close);
  const fast = sma(closes, 10);
  const slow = sma(closes, 30);
  const last = closes.length - 1;
  const prevFast = fast[last - 1];
  const prevSlow = slow[last - 1];
  const curFast = fast[last];
  const curSlow = slow[last];
  if (Number.isFinite(prevFast) && Number.isFinite(prevSlow)) {
    if (prevFast <= prevSlow && curFast > curSlow) {
      return signal('golden_cross', 1, (curFast - curSlow) / curSlow / 0.01, 'SMA10 crossed above SMA30');
    }
    if (prevFast >= prevSlow && curFast < curSlow) {
      return signal('death_cross', -1, (curSlow - curFast) / curSlow / 0.01, 'SMA10 crossed below SMA30');
    }
  }
  return none('No SMA crossover this cycle.');
}

/** RSI(14) recovering out of oversold (<30), or breaking overbought (>70). */
function detectRsiReversal(candles: Candle[]): PatternResult {
  const closes = candles.map((c) => c.close);
  const r = rsi(closes, 14);
  const last = closes.length - 1;
  const curRsi = r[last];
  const prevRsi = r[last - 1];
  if (Number.isFinite(curRsi) && Number.isFinite(prevRsi)) {
    if (prevRsi < 30 && curRsi >= 30) {
      return signal('rsi_oversold_recovery', 1, 0.5, `RSI recovered through 30 (now ${curRsi.toFixed(1)})`);
    }
    if (curRsi > 70) {
      return signal('rsi_overbought', -1, 0.5, `RSI overbought (${curRsi.toFixed(1)})`);
    }
  }
  return none('No RSI signal this cycle.');
}

/** Original default: SMA crossover first, falling back to an RSI reversal. */
function detectSmaRsiCombined(candles: Candle[]): PatternResult {
  const crossover = detectSmaCrossover(candles);
  if (crossover.type !== 'none') return crossover;
  return detectRsiReversal(candles);
}

/** MACD(12,26) line crossing its 9-period signal line. */
function detectMacdCrossover(candles: Candle[]): PatternResult {
  if (candles.length < 35) return none('Not enough history yet (need 35+ candles).');
  const closes = candles.map((c) => c.close);
  const emaFast = ema(closes, 12);
  const emaSlow = ema(closes, 26);
  const macdLine = closes.map((_, i) => (Number.isFinite(emaFast[i]) && Number.isFinite(emaSlow[i]) ? emaFast[i] - emaSlow[i] : NaN));

  const firstValid = macdLine.findIndex((v) => Number.isFinite(v));
  const signalTail = ema(macdLine.slice(firstValid), 9);
  const signalLine: number[] = new Array(macdLine.length).fill(NaN);
  for (let i = 0; i < signalTail.length; i++) signalLine[firstValid + i] = signalTail[i];

  const last = closes.length - 1;
  const curMacd = macdLine[last];
  const curSignal = signalLine[last];
  const prevMacd = macdLine[last - 1];
  const prevSignal = signalLine[last - 1];
  if ([curMacd, curSignal, prevMacd, prevSignal].every(Number.isFinite)) {
    const gap = Math.abs(curMacd - curSignal) / Math.abs(closes[last]) / 0.005;
    if (prevMacd <= prevSignal && curMacd > curSignal) {
      return signal('macd_bullish_cross', 1, gap, `MACD ${curMacd.toFixed(2)} crossed above signal ${curSignal.toFixed(2)}`);
    }
    if (prevMacd >= prevSignal && curMacd < curSignal) {
      return signal('macd_bearish_cross', -1, gap, `MACD ${curMacd.toFixed(2)} crossed below signal ${curSignal.toFixed(2)}`);
    }
  }
  return none('No MACD crossover this cycle.');
}

/** Price closing outside a 20-period, 2-standard-deviation Bollinger Band (mean reversion). */
function detectBollingerBands(candles: Candle[]): PatternResult {
  if (candles.length < 20) return none('Not enough history yet (need 20+ candles).');
  const closes = candles.map((c) => c.close);
  const middle = sma(closes, 20);
  const sd = stddev(closes, 20);
  const last = closes.length - 1;
  if (!Number.isFinite(middle[last]) || !sd[last]) return none('Not enough history yet.');
  const upper = middle[last] + 2 * sd[last];
  const lower = middle[last] - 2 * sd[last];
  const close = closes[last];
  if (close < lower) {
    return signal('bollinger_oversold', 1, (lower - close) / sd[last], `Close ${close.toFixed(2)} broke below lower band ${lower.toFixed(2)}`);
  }
  if (close > upper) {
    return signal('bollinger_overbought', -1, (close - upper) / sd[last], `Close ${close.toFixed(2)} broke above upper band ${upper.toFixed(2)}`);
  }
  return none('Price within Bollinger Bands.');
}

const DONCHIAN_WINDOW = 20;

/** Close breaking above/below the prior 20-bar high/low - a trend-following breakout. */
function detectDonchianBreakout(candles: Candle[]): PatternResult {
  if (candles.length < DONCHIAN_WINDOW + 1) return none(`Not enough history yet (need ${DONCHIAN_WINDOW + 1}+ candles).`);
  const last = candles.length - 1;
  const priorWindow = candles.slice(last - DONCHIAN_WINDOW, last); // excludes the current candle
  const highestHigh = Math.max(...priorWindow.map((c) => c.high));
  const lowestLow = Math.min(...priorWindow.map((c) => c.low));
  const close = candles[last].close;
  if (close > highestHigh) {
    return signal(
      'donchian_breakout_up',
      1,
      (close - highestHigh) / highestHigh / 0.01,
      `Close ${close.toFixed(2)} broke above ${DONCHIAN_WINDOW}-bar high ${highestHigh.toFixed(2)}`
    );
  }
  if (close < lowestLow) {
    return signal(
      'donchian_breakout_down',
      -1,
      (lowestLow - close) / lowestLow / 0.01,
      `Close ${close.toFixed(2)} broke below ${DONCHIAN_WINDOW}-bar low ${lowestLow.toFixed(2)}`
    );
  }
  return none(`Price within the ${DONCHIAN_WINDOW}-bar range.`);
}

// Fallback consolidation window when the candle series doesn't span a full
// previous calendar day (e.g. coarse 1D/1W intervals, or too little history)
// - a rolling N-bar high/low stands in for "yesterday's range" so the
// strategy still works on lower timeframes with only same-day data.
const BOX_ROLLING_WINDOW = 20;

function dateKey(iso: string): string {
  return iso.slice(0, 10);
}

interface Box {
  top: number;
  bottom: number;
  label: string;
}

/**
 * Prefers the previous calendar day's high/low as the box (the classic
 * "PDH/PDL" day-trading setup); falls back to a rolling BOX_ROLLING_WINDOW-bar
 * high/low when there isn't a distinct prior day in the candle series yet.
 */
function computeBox(candles: Candle[]): Box | null {
  const last = candles.length - 1;
  if (last < 1) return null;
  const lastDate = dateKey(candles[last].time);

  const dateOrder: string[] = [];
  for (const c of candles) {
    const d = dateKey(c.time);
    if (dateOrder[dateOrder.length - 1] !== d) dateOrder.push(d);
  }
  const priorDate = dateOrder.length >= 2 ? dateOrder[dateOrder.length - 2] : null;

  if (priorDate && priorDate !== lastDate) {
    const priorDayCandles = candles.filter((c) => dateKey(c.time) === priorDate);
    if (priorDayCandles.length >= 3) {
      return {
        top: Math.max(...priorDayCandles.map((c) => c.high)),
        bottom: Math.min(...priorDayCandles.map((c) => c.low)),
        label: "previous day's range"
      };
    }
  }

  if (candles.length < BOX_ROLLING_WINDOW + 1) return null;
  const window = candles.slice(last - BOX_ROLLING_WINDOW, last); // excludes the current candle
  return {
    top: Math.max(...window.map((c) => c.high)),
    bottom: Math.min(...window.map((c) => c.low)),
    label: `${BOX_ROLLING_WINDOW}-bar consolidation range`
  };
}

// How many consecutive bars a breakout must hold before a pullback to the
// box edge counts as a "confirmed breakout give-back" exit rather than an
// immediate one-bar failed breakout (trap fade, handled separately below).
const BOX_CONFIRM_BARS = 2;

/**
 * Day-trading box breakout: box = previous day's high/low (PDH/PDL), or a
 * rolling consolidation range as a fallback. A close outside the box is a
 * breakout in that direction. Two distinct exits, checked in this order:
 *
 * 1. Trap fade - a genuine "stop hunt": price was inside the box two bars
 *    ago, poked outside one bar ago, and is already back inside now. A
 *    small, quick round trip is expected here (that's what a failed
 *    breakout looks like) - it only fires for that specific one-bar
 *    poke-and-reverse shape.
 * 2. Confirmed give-back - once a breakout has held for BOX_CONFIRM_BARS+
 *    consecutive bars (a real move, not just a one-bar poke), exit as soon
 *    as price closes back at/below the box edge, instead of requiring a
 *    full round trip to the *opposite* edge of the box. Using the box edge
 *    itself (not the midpoint) as the trigger keeps this reactive enough to
 *    actually fire during a normal trading day - the midpoint of a whole
 *    previous day's range is often too far away to ever give back to.
 *
 * The BOX_CONFIRM_BARS gate is what keeps this from collapsing back into
 * the trap-fade case: a breakout that only lasted one bar before reverting
 * is handled by rule 1 above, not this one.
 */
function detectBoxBreakout(candles: Candle[]): PatternResult {
  const box = computeBox(candles);
  if (!box) return none(`Not enough history yet (need ${BOX_ROLLING_WINDOW + 1}+ candles, or a full previous trading day).`);
  const { top, bottom, label } = box;
  const range = top - bottom;
  if (range <= 0) return none('Box has no range yet.');

  const last = candles.length - 1;
  const close = candles[last].close;
  const prevClose = candles[last - 1]?.close;
  const prevPrevClose = candles[last - 2]?.close;

  if (prevPrevClose !== undefined && prevClose !== undefined) {
    const wasInsideBeforePoke = prevPrevClose >= bottom && prevPrevClose <= top;
    if (wasInsideBeforePoke && prevClose > top && close <= top && close >= bottom) {
      return signal('box_trap_fade_down', -1, (prevClose - close) / range, `Failed breakout above ${label} (${top.toFixed(2)}) - faded back inside`);
    }
    if (wasInsideBeforePoke && prevClose < bottom && close >= bottom && close <= top) {
      return signal('box_trap_fade_up', 1, (close - prevClose) / range, `Failed breakdown below ${label} (${bottom.toFixed(2)}) - faded back inside`);
    }
  }

  if (close > top) {
    return signal('box_breakout_up', 1, (close - top) / range, `Close ${close.toFixed(2)} broke above ${label} (${top.toFixed(2)})`);
  }
  if (close < bottom) {
    return signal('box_breakout_down', -1, (bottom - close) / range, `Close ${close.toFixed(2)} broke below ${label} (${bottom.toFixed(2)})`);
  }

  const recentCloses = candles.slice(Math.max(0, last - BOX_CONFIRM_BARS), last).map((c) => c.close);
  const confirmedUp = recentCloses.length === BOX_CONFIRM_BARS && recentCloses.every((c) => c > top);
  const confirmedDown = recentCloses.length === BOX_CONFIRM_BARS && recentCloses.every((c) => c < bottom);

  if (confirmedUp) {
    return signal('box_giveback_down', -1, (top - close) / range, `Gave back below ${label} top (${top.toFixed(2)}) after a ${BOX_CONFIRM_BARS}+ bar breakout`);
  }
  if (confirmedDown) {
    return signal('box_giveback_up', 1, (close - bottom) / range, `Gave back above ${label} bottom (${bottom.toFixed(2)}) after a ${BOX_CONFIRM_BARS}+ bar breakdown`);
  }

  return none(`Price inside ${label} (${bottom.toFixed(2)}-${top.toFixed(2)}) - avoiding the middle.`);
}

export interface PatternStrategy {
  id: PatternStrategyId;
  label: string;
  description: string;
  detect: (candles: Candle[]) => PatternResult;
}

export const PATTERN_STRATEGIES: PatternStrategy[] = [
  {
    id: 'sma_rsi_combined',
    label: 'SMA + RSI (combined)',
    description: 'Original default: SMA10/30 crossover, falling back to an RSI oversold/overbought reversal.',
    detect: detectSmaRsiCombined
  },
  {
    id: 'sma_crossover',
    label: 'SMA crossover',
    description: 'Golden/death cross between the 10-day and 30-day simple moving averages.',
    detect: detectSmaCrossover
  },
  {
    id: 'rsi_reversal',
    label: 'RSI reversal',
    description: 'RSI(14) recovering out of oversold (<30), or breaking overbought (>70).',
    detect: detectRsiReversal
  },
  {
    id: 'macd_crossover',
    label: 'MACD crossover',
    description: 'MACD(12,26) line crossing its 9-period signal line - a momentum strategy.',
    detect: detectMacdCrossover
  },
  {
    id: 'bollinger_bands',
    label: 'Bollinger Bands reversion',
    description: 'Price closing outside a 20-period, 2-standard-deviation band - a mean-reversion strategy.',
    detect: detectBollingerBands
  },
  {
    id: 'donchian_breakout',
    label: 'Donchian channel breakout',
    description: `Close breaking above/below the prior ${DONCHIAN_WINDOW}-bar high/low - a trend-following breakout strategy.`,
    detect: detectDonchianBreakout
  },
  {
    id: 'box_breakout',
    label: 'Box breakout (PDH/PDL)',
    description:
      "Day-trading box strategy: box = previous day's high/low (or a rolling consolidation range as fallback). Trades a clean close outside the box. Exits either on a quick one-bar failed breakout (faded the other way), or by giving back below the box edge after a confirmed multi-bar breakout.",
    detect: detectBoxBreakout
  }
];

export const DEFAULT_STRATEGY_ID: PatternStrategyId = 'sma_rsi_combined';

export function getStrategyById(id: string): PatternStrategy {
  return PATTERN_STRATEGIES.find((s) => s.id === id) ?? PATTERN_STRATEGIES.find((s) => s.id === DEFAULT_STRATEGY_ID)!;
}
