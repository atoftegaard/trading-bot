import type { CombinedSignal, PatternResult, NewsScore, StrategyWeights } from '../types.js';

export function combineSignal(
  symbol: string,
  pattern: PatternResult,
  news: NewsScore,
  weights: StrategyWeights
): CombinedSignal {
  // Pattern direction: bullish patterns push toward buy, bearish toward sell.
  const patternDirection =
    pattern.type === 'golden_cross' || pattern.type === 'rsi_oversold_recovery'
      ? 1
      : pattern.type === 'death_cross' || pattern.type === 'rsi_overbought'
        ? -1
        : 0;

  const newsDirection = Math.sign(news.averageSentiment);

  const score =
    weights.patternWeight * patternDirection * pattern.strength +
    weights.newsWeight * newsDirection * news.strength;

  const confidence = Math.min(1, Math.abs(score));

  let action: CombinedSignal['action'] = 'hold';
  if (score >= weights.buyConfidenceThreshold) action = 'buy';
  else if (score <= -weights.sellConfidenceThreshold) action = 'sell';

  const reasoning =
    `pattern=${pattern.type} (strength ${pattern.strength.toFixed(2)}, dir ${patternDirection}); ` +
    `news avgSentiment=${news.averageSentiment.toFixed(2)} over ${news.articleCount} articles ` +
    `(strength ${news.strength.toFixed(2)}); combined score=${score.toFixed(2)} vs thresholds ` +
    `[buy>=${weights.buyConfidenceThreshold}, sell<=-${weights.sellConfidenceThreshold}]`;

  return {
    symbol,
    action,
    confidence,
    pattern,
    news,
    reasoning,
    generatedAt: new Date().toISOString()
  };
}

export const defaultWeights: StrategyWeights = {
  version: 1,
  patternWeight: 0.6,
  newsWeight: 0.4,
  buyConfidenceThreshold: 0.35,
  sellConfidenceThreshold: 0.35,
  updatedAt: new Date().toISOString(),
  notes: 'Initial hand-picked weights - not yet calibrated against any real performance history.'
};
