// Company news + a crude sentiment score. Uses Finnhub's free-tier company
// news endpoint by default (https://finnhub.io/docs/api/company-news).
// Finnhub's free tier does not include a dedicated sentiment score for this
// endpoint, so sentiment is estimated locally with a keyword-based scorer
// (see scoreSentiment below) - simple on purpose, and the first thing worth
// upgrading once the rest of the pipeline is proven out (a small local NLP
// model or a paid sentiment endpoint are natural next steps).
import fetch from 'node-fetch';
import { env } from '../config/env.js';
import type { NewsItem, NewsScore } from '../types.js';

const POSITIVE_WORDS = [
  'beats', 'beat', 'surge', 'soars', 'record', 'upgrade', 'upgraded', 'outperform',
  'strong', 'growth', 'profit', 'raises', 'raised', 'bullish', 'wins', 'approval'
];
const NEGATIVE_WORDS = [
  'misses', 'miss', 'plunge', 'falls', 'downgrade', 'downgraded', 'underperform',
  'weak', 'loss', 'cuts', 'cut', 'bearish', 'lawsuit', 'recall', 'investigation', 'fraud'
];

function scoreSentiment(text: string): number {
  const lower = text.toLowerCase();
  let score = 0;
  for (const w of POSITIVE_WORDS) if (lower.includes(w)) score += 1;
  for (const w of NEGATIVE_WORDS) if (lower.includes(w)) score -= 1;
  const total = POSITIVE_WORDS.length + NEGATIVE_WORDS.length;
  return Math.max(-1, Math.min(1, score / Math.min(6, total)));
}

interface FinnhubNewsItem {
  headline: string;
  summary: string;
  source: string;
  url: string;
  datetime: number; // unix seconds
}

export async function getRecentNews(symbol: string, daysBack = 3): Promise<NewsItem[]> {
  if (!env.NEWS_API_KEY) {
    throw new Error('NEWS_API_KEY not set - get a free key at https://finnhub.io');
  }
  const to = new Date();
  const from = new Date(to.getTime() - daysBack * 24 * 60 * 60 * 1000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const url = `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(symbol)}&from=${fmt(from)}&to=${fmt(to)}&token=${env.NEWS_API_KEY}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Finnhub news fetch failed: ${res.status} ${await res.text()}`);
  const raw = (await res.json()) as FinnhubNewsItem[];
  return raw.slice(0, 20).map((n) => ({
    headline: n.headline,
    summary: n.summary,
    source: n.source,
    url: n.url,
    publishedAt: new Date(n.datetime * 1000).toISOString(),
    sentiment: scoreSentiment(`${n.headline} ${n.summary}`)
  }));
}

const DEMO_HEADLINES = [
  { headline: '{SYM} beats quarterly earnings estimates, raises guidance', tone: 1 },
  { headline: '{SYM} announces new product line, analysts bullish', tone: 1 },
  { headline: '{SYM} shares steady after in-line results', tone: 0 },
  { headline: '{SYM} misses revenue expectations, shares fall', tone: -1 },
  { headline: 'Analyst downgrades {SYM} citing weak demand', tone: -1 }
];

/**
 * Same fallback philosophy as data/marketData.ts: if no NEWS_API_KEY is
 * configured, returns clearly-synthetic news so the pipeline is runnable
 * end-to-end before you've signed up for anything. Real accuracy depends on
 * wiring up a real key.
 */
export async function getRecentNewsSafe(symbol: string): Promise<{ items: NewsItem[]; demo: boolean }> {
  if (!env.NEWS_API_KEY) {
    const now = Date.now();
    const items = DEMO_HEADLINES.map((h, i) => ({
      headline: h.headline.replace('{SYM}', symbol),
      summary: '(demo mode - synthetic headline, not real news)',
      source: 'demo',
      url: '',
      publishedAt: new Date(now - i * 6 * 60 * 60 * 1000).toISOString(),
      sentiment: h.tone === 0 ? 0 : h.tone * (0.4 + Math.random() * 0.4)
    }));
    return { items, demo: true };
  }
  return { items: await getRecentNews(symbol), demo: false };
}

/**
 * Keyword-based fallback scorer, used only when ANTHROPIC_API_KEY isn't
 * configured. See src/ai/newsAnalyzer.ts for the real (AI-based) scorer -
 * that one is what should be driving actual trading decisions.
 */
export function summarizeNews(items: NewsItem[]): NewsScore {
  const scored = items.filter((i) => i.sentiment !== null) as (NewsItem & { sentiment: number })[];
  if (!scored.length) return { averageSentiment: 0, articleCount: 0, strength: 0, source: 'keyword_fallback' };
  const avg = scored.reduce((sum, i) => sum + i.sentiment, 0) / scored.length;
  // More corroborating articles = more confidence, capped so one viral
  // headline can't dominate.
  const volumeFactor = Math.min(1, scored.length / 6);
  return {
    averageSentiment: avg,
    articleCount: scored.length,
    strength: Math.abs(avg) * volumeFactor,
    source: 'keyword_fallback'
  };
}
