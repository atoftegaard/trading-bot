// This is the actual "AI" in the bot: an LLM (Claude) reads each batch of
// news for a symbol and reasons about it, rather than the crude
// keyword-counting fallback in data/newsClient.ts. This matters because
// news is where pattern-matching (numbers in, numbers out) genuinely isn't
// enough - judging whether a headline is even *about* the company you're
// watching, whether it's material (an earnings miss vs. a routine
// executive-hire announcement), and whether the tone is actually
// positive/negative for the stock requires the kind of contextual reading
// an LLM is good at and keyword matching is not.
//
// One call per symbol per cycle (all of that symbol's headlines batched
// into one prompt) - this is deliberate to keep cost and latency bounded;
// do not change this to one call per article.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { env } from '../config/env.js';
import type { NewsItem, NewsScore } from '../types.js';
import { summarizeNews } from '../data/newsClient.js';

const client = env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }) : null;

const AiVerdictSchema = z.object({
  overallSentiment: z.number().min(-1).max(1),
  materiality: z.number().min(0).max(1),
  relevantArticleCount: z.number().int().min(0),
  reasoning: z.string()
});
export type AiNewsVerdict = z.infer<typeof AiVerdictSchema>;

export function aiAnalysisAvailable(): boolean {
  return client !== null;
}

/**
 * Sends the batch of recent headlines/summaries for one symbol to Claude
 * and asks for a structured trading-relevant verdict. Throws if
 * ANTHROPIC_API_KEY isn't configured - callers should check
 * aiAnalysisAvailable() first and fall back to the keyword scorer.
 */
export async function analyzeNewsWithAi(symbol: string, items: NewsItem[]): Promise<AiNewsVerdict> {
  if (!client) throw new Error('ANTHROPIC_API_KEY not configured.');
  if (items.length === 0) {
    return { overallSentiment: 0, materiality: 0, relevantArticleCount: 0, reasoning: 'No recent news.' };
  }

  const articleBlock = items
    .map((n, i) => `[${i + 1}] (${n.publishedAt}, ${n.source}) ${n.headline}\n${n.summary}`)
    .join('\n\n');

  const message = await client.messages.create({
    model: 'claude-sonnet-4-5',
    max_tokens: 500,
    system:
      'You are a cautious equity research assistant supporting an automated long-only stock trading bot. ' +
      'You will be given recent news headlines/summaries for one stock ticker. Judge them strictly for their ' +
      'likely near-term impact on that specific company\'s stock price. Ignore articles that only mention the ' +
      'company in passing or are about a different, similarly-named entity. Be conservative: routine news ' +
      '(minor product updates, analyst reiterations, general market commentary) should score close to 0 ' +
      'materiality. Respond with ONLY a JSON object, no other text, matching this shape exactly: ' +
      '{"overallSentiment": number from -1 to 1, "materiality": number from 0 to 1, ' +
      '"relevantArticleCount": integer, "reasoning": "one or two sentences"}',
    messages: [
      {
        role: 'user',
        content: `Ticker: ${symbol}\n\nRecent articles:\n\n${articleBlock}`
      }
    ]
  });

  const textBlock = message.content.find((b) => b.type === 'text');
  if (!textBlock || textBlock.type !== 'text') {
    throw new Error('Claude did not return a text response for news analysis.');
  }

  let parsed: unknown;
  try {
    // Strip potential markdown code fences defensively even though the
    // prompt asks for raw JSON.
    const cleaned = textBlock.text.trim().replace(/^```json\s*/i, '').replace(/```$/, '');
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Failed to parse Claude's news analysis as JSON: ${(err as Error).message}. Raw: ${textBlock.text}`);
  }

  return AiVerdictSchema.parse(parsed);
}

/** Converts an AI verdict into the same NewsScore shape the rest of the app expects. */
export function verdictToNewsScore(verdict: AiNewsVerdict): NewsScore {
  return {
    averageSentiment: verdict.overallSentiment,
    articleCount: verdict.relevantArticleCount,
    strength: Math.abs(verdict.overallSentiment) * verdict.materiality,
    source: 'ai',
    aiReasoning: verdict.reasoning
  };
}

/**
 * Single entry point the trading cycle should call: uses Claude when
 * configured, and only falls back to the crude keyword scorer if the AI
 * call fails or no API key is set - with the fallback clearly flagged in
 * the returned NewsScore.source so it's visible in logs/dashboard, not
 * silent.
 */
export async function getNewsScore(symbol: string, items: NewsItem[]): Promise<NewsScore> {
  if (aiAnalysisAvailable()) {
    try {
      const verdict = await analyzeNewsWithAi(symbol, items);
      return verdictToNewsScore(verdict);
    } catch (err) {
      console.warn(`[ai/newsAnalyzer] AI analysis failed for ${symbol}, falling back to keyword scorer: ${(err as Error).message}`);
    }
  }
  return summarizeNews(items);
}
