import { env } from '../config/env.js';
import type { AccountSnapshot, CombinedSignal } from '../types.js';

export interface RiskDecision {
  approved: boolean;
  reason: string;
  quantity: number; // 0 if not approved
}

/**
 * Every proposed trade must pass through here before it reaches the broker
 * client. This is the one place "no leverage, no shorts, bounded risk" gets
 * enforced in application logic - keep it boring and readable. It backs up
 * (does not replace) using a cash account at the broker, which blocks
 * margin/shorting structurally.
 */
export function evaluateTrade(
  signal: CombinedSignal,
  account: AccountSnapshot,
  currentPrice: number,
  killSwitchEngaged: boolean
): RiskDecision {
  if (killSwitchEngaged) {
    return { approved: false, reason: 'Kill switch is engaged. No trades until manually re-enabled.', quantity: 0 };
  }

  if (signal.action === 'hold') {
    return { approved: false, reason: 'Signal is hold.', quantity: 0 };
  }

  // No shorting: only ever sell a position we actually hold, and never more
  // shares than we hold.
  if (signal.action === 'sell') {
    const position = account.positions.find((p) => p.symbol === signal.symbol);
    if (!position || position.quantity <= 0) {
      return { approved: false, reason: 'Sell signal but no long position exists - shorting is disabled by design.', quantity: 0 };
    }
    return { approved: true, reason: 'Closing existing long position.', quantity: position.quantity };
  }

  // Buy path.
  const dailyLossLimit = account.equity * env.MAX_DAILY_LOSS_PCT;
  if (account.realizedPnlToday <= -dailyLossLimit) {
    return {
      approved: false,
      reason: `Daily loss limit hit (realized ${account.realizedPnlToday.toFixed(2)} <= -${dailyLossLimit.toFixed(2)}). Trading paused for the rest of the day.`,
      quantity: 0
    };
  }

  if (account.positions.length >= env.MAX_OPEN_POSITIONS) {
    return { approved: false, reason: `Already at MAX_OPEN_POSITIONS (${env.MAX_OPEN_POSITIONS}).`, quantity: 0 };
  }

  const existing = account.positions.find((p) => p.symbol === signal.symbol);
  if (existing) {
    return { approved: false, reason: 'Already holding this symbol - not pyramiding into an existing position.', quantity: 0 };
  }

  // No leverage: never spend more cash than we actually have.
  const maxSpend = Math.min(account.equity * env.MAX_POSITION_PCT_OF_EQUITY, account.cash);
  if (maxSpend < currentPrice) {
    return { approved: false, reason: 'Not enough cash within the position-size cap to buy even 1 share.', quantity: 0 };
  }
  const quantity = Math.floor(maxSpend / currentPrice);

  return {
    approved: true,
    reason: `Within risk limits: spending ~${(quantity * currentPrice).toFixed(2)} (cap ${maxSpend.toFixed(2)}), cash-funded, no margin.`,
    quantity
  };
}
