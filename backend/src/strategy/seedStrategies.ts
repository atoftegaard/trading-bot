// The strategy list ships with these 7 pre-defined - the same 7 that used
// to be hardcoded TypeScript (strategy/patterns.ts, now deleted) before
// every strategy became data. They're seeded once into strategy_definitions
// the first time the app runs against a fresh DB (see store.ts) and are
// ordinary rows after that - editable and deletable exactly like anything a
// user creates, nothing distinguishes them. See
// strategy/strategyMigration.test.ts for the equivalence check against the
// original implementations these were translated from.
export const DEFAULT_STRATEGY_ID = 'sma_rsi_combined';

export interface SeedStrategy {
  id: string;
  label: string;
  description: string;
  entryExpr: string;
  exitExpr: string;
}

export const SEED_STRATEGIES: SeedStrategy[] = [
  {
    id: 'sma_crossover',
    label: 'SMA crossover',
    description: 'Golden/death cross between the 10-day and 30-day simple moving averages.',
    entryExpr: 'sma(10) crosses_above sma(30)',
    exitExpr: 'sma(10) crosses_below sma(30)'
  },
  {
    id: 'rsi_reversal',
    label: 'RSI reversal',
    description: 'RSI(14) recovering out of oversold (<30), or breaking overbought (>70).',
    entryExpr: 'rsi(14) crosses_above 30',
    exitExpr: 'rsi(14) > 70'
  },
  {
    id: 'sma_rsi_combined',
    label: 'SMA + RSI (combined)',
    description: 'SMA10/30 crossover, or an RSI(14) oversold/overbought reversal - either one is enough to signal.',
    entryExpr: '(sma(10) crosses_above sma(30)) or (rsi(14) crosses_above 30)',
    exitExpr: '(sma(10) crosses_below sma(30)) or (rsi(14) > 70)'
  },
  {
    id: 'macd_crossover',
    label: 'MACD crossover',
    description: 'MACD(12,26) line crossing its 9-period signal line - a momentum strategy.',
    entryExpr: 'macd_line(12,26) crosses_above macd_signal(12,26,9)',
    exitExpr: 'macd_line(12,26) crosses_below macd_signal(12,26,9)'
  },
  {
    id: 'bollinger_bands',
    label: 'Bollinger Bands reversion',
    description: 'Price closing outside a 20-period, 2-standard-deviation band - a mean-reversion strategy.',
    entryExpr: 'close < bollinger_lower(20, 2)',
    exitExpr: 'close > bollinger_upper(20, 2)'
  },
  {
    id: 'donchian_breakout',
    label: 'Donchian channel breakout',
    description: 'Close breaking above/below the prior 20-bar high/low - a trend-following breakout strategy.',
    entryExpr: 'close > donchian_high(20)',
    exitExpr: 'close < donchian_low(20)'
  },
  {
    id: 'box_breakout',
    label: 'Box breakout (PDH/PDL)',
    description:
      "Day-trading box strategy: box = previous calendar day's high/low. Enters on a clean close outside the box, or on a quick failed-breakout fade back inside; exits the same way in reverse, or by giving back below the box edge after a confirmed 2-bar breakout. Needs at least one full previous trading day of history to fire - unlike the original, there's no rolling-window fallback before that (see coalesce() in the syntax reference if you want to add one back).",
    entryExpr:
      'close > pdh() or (close[-2] >= pdl() and close[-2] <= pdh() and close[-1] < pdl() and close >= pdl() and close <= pdh()) or (close[-1] < pdl() and close[-2] < pdl() and close >= pdl())',
    exitExpr:
      'close < pdl() or (close[-2] >= pdl() and close[-2] <= pdh() and close[-1] > pdh() and close <= pdh() and close >= pdl()) or (close[-1] > pdh() and close[-2] > pdh() and close <= pdh())'
  }
];
