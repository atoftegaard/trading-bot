// Compiles every stored strategy (strategy_definitions table, see store.ts)
// into the PatternStrategy shape engine/tradingCycle.ts,
// strategy/strategyComparison.ts, and server.ts's strategy endpoints
// actually work with. There's exactly one kind of strategy - the 7 that
// ship seeded (strategy/seedStrategies.ts) are ordinary rows, no different
// from one a user creates via POST /api/strategy-definitions. Recompiled
// from the DB on every call rather than cached - strategy counts are tiny
// and this is only ever called once per trading cycle / API request, not a
// hot path.
import type { PatternStrategy } from '../types.js';
import { compileExpression } from './expressionLanguage.js';
import { DEFAULT_STRATEGY_ID } from './seedStrategies.js';
import * as store from '../store/store.js';

export { DEFAULT_STRATEGY_ID };

export function listStrategies(): PatternStrategy[] {
  return store.listStrategies().map(
    (def): PatternStrategy => ({
      id: def.id,
      label: def.label,
      description: def.description,
      // A compile error here would mean a row was saved without going
      // through server.ts's validate-then-save path - treat as a bug, not
      // something to silently hide from the strategy list.
      detect: compileExpression(def.entryExpr, def.exitExpr).detect
    })
  );
}

export function getStrategyById(id: string): PatternStrategy {
  const strategies = listStrategies();
  return strategies.find((s) => s.id === id) ?? strategies.find((s) => s.id === DEFAULT_STRATEGY_ID) ?? strategies[0];
}
