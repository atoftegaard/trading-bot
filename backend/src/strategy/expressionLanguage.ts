// A small, safe expression language for user-defined ("custom") strategies:
// two text expressions (entry/exit) get compiled once into an AST and
// evaluated per detect() call. Deliberately NOT eval()/new Function() - this
// runs unattended in a backend that will eventually place real trades
// (see CONTEXT.md's safety-architecture section), so it's a hand-rolled
// tokenizer + recursive-descent parser + a pure tree-walking evaluator, with
// nothing user-supplied ever reaching the JS engine as code.
//
// Grammar (informal):
//   boolExpr   := orExpr
//   orExpr     := andExpr ('or' andExpr)*
//   andExpr    := notExpr ('and' notExpr)*
//   notExpr    := 'not' notExpr | '(' boolExpr ')' | comparison
//   comparison := numExpr comparator numExpr
//   comparator := '>' | '<' | '>=' | '<=' | '==' | 'crosses_above' | 'crosses_below'
//   numExpr    := term (('+' | '-') term)*
//   term       := unary (('*' | '/') unary)*
//   unary      := '-' unary | primary
//   primary    := NUMBER | IDENT '(' numExpr (',' numExpr)* ')' | priceRef | '(' numExpr ')'
//   priceRef   := ('close' | 'open' | 'high' | 'low') ('[' '-' NUMBER ']')?
//
// See the frontend's syntax reference for the full function/keyword list and
// worked examples - this file is the single source of truth it's built from.
import type { Candle, PatternResult } from '../types.js';
import {
  sma,
  ema,
  rsi,
  macdLine,
  macdSignal,
  bollingerUpper,
  bollingerLower,
  donchianHigh,
  donchianLow,
  previousDayHigh,
  previousDayLow
} from './indicators.js';

export class ExpressionError extends Error {
  constructor(
    message: string,
    public readonly position: number
  ) {
    super(message);
    this.name = 'ExpressionError';
  }
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

type TokenType = 'number' | 'ident' | 'punct' | 'eof';

interface Token {
  type: TokenType;
  value: string;
  position: number;
}

const PUNCT_TOKENS = ['>=', '<=', '==', '>', '<', '(', ')', ',', '[', ']'] as const;

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const start = i;
      while (i < src.length && /[0-9.]/.test(src[i])) i++;
      const raw = src.slice(start, i);
      if (!/^\d+(\.\d+)?$|^\d*\.\d+$/.test(raw)) throw new ExpressionError(`Invalid number '${raw}'`, start);
      tokens.push({ type: 'number', value: raw, position: start });
      continue;
    }
    if (/[a-zA-Z_]/.test(c)) {
      const start = i;
      while (i < src.length && /[a-zA-Z0-9_]/.test(src[i])) i++;
      tokens.push({ type: 'ident', value: src.slice(start, i).toLowerCase(), position: start });
      continue;
    }
    // '+' and '-' aren't in PUNCT_TOKENS above since they need no special
    // multi-char handling, but are still valid single-char punctuation.
    if (c === '+' || c === '-' || c === '*' || c === '/') {
      tokens.push({ type: 'punct', value: c, position: i });
      i++;
      continue;
    }
    const multi = PUNCT_TOKENS.find((p) => p.length > 1 && src.startsWith(p, i));
    if (multi) {
      tokens.push({ type: 'punct', value: multi, position: i });
      i += multi.length;
      continue;
    }
    if (PUNCT_TOKENS.includes(c as (typeof PUNCT_TOKENS)[number])) {
      tokens.push({ type: 'punct', value: c, position: i });
      i++;
      continue;
    }
    throw new ExpressionError(`Unexpected character '${c}'`, i);
  }
  tokens.push({ type: 'eof', value: '', position: src.length });
  return tokens;
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

export type NumNode =
  | { kind: 'num'; value: number }
  // offset: bars back from the current one - 0 for the bare `close`, 2 for `close[-2]`.
  | { kind: 'price'; field: 'close' | 'open' | 'high' | 'low'; offset: number }
  | { kind: 'call'; name: string; args: number[] }
  // coalesce(a, b): a if it's not NaN, else b - unlike the indicator
  // functions above, its arguments are full expressions (e.g. other
  // function calls), not compile-time-literal periods, so it's its own
  // node kind rather than going through FUNCTION_SPECS.
  | { kind: 'coalesce'; a: NumNode; b: NumNode }
  | { kind: 'unary'; expr: NumNode }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/'; left: NumNode; right: NumNode };

type Comparator = '>' | '<' | '>=' | '<=' | '==' | 'crosses_above' | 'crosses_below';

export type BoolNode =
  | { kind: 'compare'; op: Comparator; left: NumNode; right: NumNode }
  | { kind: 'and'; clauses: BoolNode[] }
  | { kind: 'or'; clauses: BoolNode[] }
  | { kind: 'not'; expr: BoolNode };

const PRICE_FIELDS = new Set(['close', 'open', 'high', 'low']);
const COMPARATORS = new Set<Comparator>(['>', '<', '>=', '<=', '==', 'crosses_above', 'crosses_below']);

interface FunctionSpec {
  argCount: number;
  minHistory: (args: number[]) => number;
}

const FUNCTION_SPECS: Record<string, FunctionSpec> = {
  sma: { argCount: 1, minHistory: (a) => a[0] },
  ema: { argCount: 1, minHistory: (a) => a[0] },
  rsi: { argCount: 1, minHistory: (a) => a[0] + 1 },
  macd_line: { argCount: 2, minHistory: (a) => Math.max(a[0], a[1]) },
  macd_signal: { argCount: 3, minHistory: (a) => Math.max(a[0], a[1]) + a[2] },
  bollinger_upper: { argCount: 2, minHistory: (a) => a[0] },
  bollinger_lower: { argCount: 2, minHistory: (a) => a[0] },
  donchian_high: { argCount: 1, minHistory: (a) => a[0] + 1 },
  donchian_low: { argCount: 1, minHistory: (a) => a[0] + 1 },
  // Calendar-day based, not bar-count based, so there's no bar-count floor
  // to enforce here (0) - "not enough history yet" is a still-NaN
  // pdh()/pdl() (no completed previous day yet), which the NaN-propagation
  // in evalNum/evalBool already handles safely on its own.
  pdh: { argCount: 0, minHistory: () => 0 },
  pdl: { argCount: 0, minHistory: () => 0 }
};

// ---------------------------------------------------------------------------
// Parser (recursive descent, cursor-based backtracking only for the single
// '(' ambiguity between "parenthesized boolean group" and "parenthesized
// arithmetic group" - see parseBoolPrimary).
// ---------------------------------------------------------------------------

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private next(): Token {
    return this.tokens[this.pos++];
  }

  private isPunct(value: string): boolean {
    const t = this.peek();
    return t.type === 'punct' && t.value === value;
  }

  private isIdent(value: string): boolean {
    const t = this.peek();
    return t.type === 'ident' && t.value === value;
  }

  private expectPunct(value: string): Token {
    if (!this.isPunct(value)) {
      throw new ExpressionError(`Expected '${value}' but found '${this.peek().value || 'end of expression'}'`, this.peek().position);
    }
    return this.next();
  }

  parseBoolExpr(): BoolNode {
    const node = this.parseOr();
    if (this.peek().type !== 'eof') {
      throw new ExpressionError(`Unexpected '${this.peek().value}' after a complete expression`, this.peek().position);
    }
    return node;
  }

  private parseOr(): BoolNode {
    const clauses = [this.parseAnd()];
    while (this.isIdent('or')) {
      this.next();
      clauses.push(this.parseAnd());
    }
    return clauses.length === 1 ? clauses[0] : { kind: 'or', clauses };
  }

  private parseAnd(): BoolNode {
    const clauses = [this.parseNot()];
    while (this.isIdent('and')) {
      this.next();
      clauses.push(this.parseNot());
    }
    return clauses.length === 1 ? clauses[0] : { kind: 'and', clauses };
  }

  private parseNot(): BoolNode {
    if (this.isIdent('not')) {
      this.next();
      return { kind: 'not', expr: this.parseNot() };
    }
    return this.parseBoolPrimary();
  }

  /** '(' boolExpr ')' if that parses cleanly, else falls through to a comparison (whose numExpr parsing will consume the same '(' as arithmetic grouping). */
  private parseBoolPrimary(): BoolNode {
    if (this.isPunct('(')) {
      const save = this.pos;
      this.next();
      try {
        const inner = this.parseOrInsideParens();
        this.expectPunct(')');
        return inner;
      } catch {
        this.pos = save;
      }
    }
    return this.parseComparison();
  }

  // Same as parseOr/parseAnd/parseNot but without the "must reach eof"
  // check parseBoolExpr does at the top level - used only while
  // speculatively parsing the inside of a '(...)' in parseBoolPrimary.
  private parseOrInsideParens(): BoolNode {
    const clauses = [this.parseAndInsideParens()];
    while (this.isIdent('or')) {
      this.next();
      clauses.push(this.parseAndInsideParens());
    }
    return clauses.length === 1 ? clauses[0] : { kind: 'or', clauses };
  }

  private parseAndInsideParens(): BoolNode {
    const clauses = [this.parseNot()];
    while (this.isIdent('and')) {
      this.next();
      clauses.push(this.parseNot());
    }
    return clauses.length === 1 ? clauses[0] : { kind: 'and', clauses };
  }

  private parseComparison(): BoolNode {
    const left = this.parseNumExpr();
    const opToken = this.peek();
    const op = opToken.value;
    if (!COMPARATORS.has(op as Comparator)) {
      throw new ExpressionError(
        `Expected a comparator (> < >= <= == crosses_above crosses_below) but found '${opToken.value || 'end of expression'}'`,
        opToken.position
      );
    }
    this.next();
    const right = this.parseNumExpr();
    return { kind: 'compare', op: op as Comparator, left, right };
  }

  private parseNumExpr(): NumNode {
    let left = this.parseTerm();
    while (this.isPunct('+') || this.isPunct('-')) {
      const op = this.next().value as '+' | '-';
      left = { kind: 'binary', op, left, right: this.parseTerm() };
    }
    return left;
  }

  private parseTerm(): NumNode {
    let left = this.parseUnary();
    while (this.isPunct('*') || this.isPunct('/')) {
      const op = this.next().value as '*' | '/';
      left = { kind: 'binary', op, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): NumNode {
    if (this.isPunct('-')) {
      this.next();
      return { kind: 'unary', expr: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): NumNode {
    const t = this.peek();
    if (t.type === 'number') {
      this.next();
      return { kind: 'num', value: Number(t.value) };
    }
    if (t.type === 'punct' && t.value === '(') {
      this.next();
      const inner = this.parseNumExpr();
      this.expectPunct(')');
      return inner;
    }
    if (t.type === 'ident') {
      this.next();
      if (this.isPunct('(')) {
        this.next();
        const args: NumNode[] = [];
        if (!this.isPunct(')')) {
          args.push(this.parseNumExpr());
          while (this.isPunct(',')) {
            this.next();
            args.push(this.parseNumExpr());
          }
        }
        this.expectPunct(')');
        if (t.value === 'coalesce') {
          if (args.length !== 2) throw new ExpressionError(`coalesce(...) takes 2 arguments, got ${args.length}`, t.position);
          return { kind: 'coalesce', a: args[0], b: args[1] };
        }
        return this.buildCall(t.value, args, t.position);
      }
      if (PRICE_FIELDS.has(t.value)) return { kind: 'price', field: t.value as 'close' | 'open' | 'high' | 'low', offset: this.parseOptionalOffset() };
      throw new ExpressionError(`Unknown identifier '${t.value}' - expected a function call like sma(20), or close/open/high/low`, t.position);
    }
    throw new ExpressionError(`Unexpected '${t.value || 'end of expression'}'`, t.position);
  }

  /** Parses an optional `[-N]` bars-back suffix after a bare price identifier (e.g. `close[-1]`); 0 if absent. */
  private parseOptionalOffset(): number {
    if (!this.isPunct('[')) return 0;
    this.next();
    if (!this.isPunct('-')) {
      throw new ExpressionError(`Expected a negative offset like [-1] (only looking back at past bars is supported)`, this.peek().position);
    }
    this.next();
    const numTok = this.peek();
    if (numTok.type !== 'number' || !Number.isInteger(Number(numTok.value))) {
      throw new ExpressionError(`Expected a whole number of bars, e.g. close[-1]`, numTok.position);
    }
    this.next();
    this.expectPunct(']');
    return Number(numTok.value);
  }

  private buildCall(name: string, args: NumNode[], position: number): NumNode {
    const spec = FUNCTION_SPECS[name];
    if (!spec) {
      throw new ExpressionError(`Unknown function '${name}' - available: ${Object.keys(FUNCTION_SPECS).join(', ')}`, position);
    }
    if (args.length !== spec.argCount) {
      throw new ExpressionError(`${name}(...) takes ${spec.argCount} argument(s), got ${args.length}`, position);
    }
    // Periods/params are precomputed as full-length arrays once per detect()
    // call (see buildEvaluator below) - they must be known at compile time,
    // not depend on per-bar evaluation, so every argument must be a literal.
    const literalArgs = args.map((a) => {
      if (a.kind !== 'num') throw new ExpressionError(`${name}(...) arguments must be plain numbers (e.g. sma(20)), not expressions`, position);
      return a.value;
    });
    return { kind: 'call', name, args: literalArgs };
  }
}

/** Parses a single expression string into a BoolNode AST. */
export function parseExpression(src: string): BoolNode {
  const tokens = tokenize(src);
  return new Parser(tokens).parseBoolExpr();
}

// ---------------------------------------------------------------------------
// Evaluator - given a candle series, computes every referenced indicator as
// a full-length array once (cached by "name(args)"), then walks the AST per
// bar index. Comparisons against NaN (not-enough-warmup indicator values)
// are always false in JS, so under-warmed indicators safely produce "no
// signal" rather than needing special-case guards here.
// ---------------------------------------------------------------------------

/** Computes one indicator function's full-length value array over a candle series - exported for GET /api/strategy-indicators, which uses it to plot what a strategy's decisions are based on. */
export function computeIndicatorArray(name: string, args: number[], candles: Candle[]): number[] {
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  switch (name) {
    case 'sma':
      return sma(closes, args[0]);
    case 'ema':
      return ema(closes, args[0]);
    case 'rsi':
      return rsi(closes, args[0]);
    case 'macd_line':
      return macdLine(closes, args[0], args[1]);
    case 'macd_signal':
      return macdSignal(closes, args[0], args[1], args[2]);
    case 'bollinger_upper':
      return bollingerUpper(closes, args[0], args[1]);
    case 'bollinger_lower':
      return bollingerLower(closes, args[0], args[1]);
    case 'donchian_high':
      return donchianHigh(highs, args[0]);
    case 'donchian_low':
      return donchianLow(lows, args[0]);
    case 'pdh':
      return previousDayHigh(candles);
    case 'pdl':
      return previousDayLow(candles);
    default:
      // Unreachable - buildCall() already validates against FUNCTION_SPECS.
      throw new Error(`Unknown function '${name}'`);
  }
}

function buildEvaluator(candles: Candle[]) {
  const closes = candles.map((c) => c.close);
  const opens = candles.map((c) => c.open);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const cache = new Map<string, number[]>();

  function arrayFor(name: string, args: number[]): number[] {
    const key = `${name}(${args.join(',')})`;
    const cached = cache.get(key);
    if (cached) return cached;
    const arr = computeIndicatorArray(name, args, candles);
    cache.set(key, arr);
    return arr;
  }

  function evalNum(node: NumNode, i: number): number {
    switch (node.kind) {
      case 'num':
        return node.value;
      case 'price': {
        const idx = i - node.offset;
        if (idx < 0) return NaN;
        const arr = node.field === 'close' ? closes : node.field === 'open' ? opens : node.field === 'high' ? highs : lows;
        return arr[idx];
      }
      case 'call':
        return arrayFor(node.name, node.args)[i];
      case 'coalesce': {
        const a = evalNum(node.a, i);
        return Number.isFinite(a) ? a : evalNum(node.b, i);
      }
      case 'unary':
        return -evalNum(node.expr, i);
      case 'binary': {
        const l = evalNum(node.left, i);
        const r = evalNum(node.right, i);
        switch (node.op) {
          case '+':
            return l + r;
          case '-':
            return l - r;
          case '*':
            return l * r;
          case '/':
            return l / r;
          default:
            throw new Error(`Unreachable binary op '${node.op}'`);
        }
      }
    }
  }

  function evalBool(node: BoolNode, i: number): boolean {
    switch (node.kind) {
      case 'and':
        return node.clauses.every((c) => evalBool(c, i));
      case 'or':
        return node.clauses.some((c) => evalBool(c, i));
      case 'not':
        return !evalBool(node.expr, i);
      case 'compare': {
        if (node.op === 'crosses_above' || node.op === 'crosses_below') {
          if (i === 0) return false;
          const prevL = evalNum(node.left, i - 1);
          const prevR = evalNum(node.right, i - 1);
          const curL = evalNum(node.left, i);
          const curR = evalNum(node.right, i);
          if (![prevL, prevR, curL, curR].every(Number.isFinite)) return false;
          return node.op === 'crosses_above' ? prevL <= prevR && curL > curR : prevL >= prevR && curL < curR;
        }
        const l = evalNum(node.left, i);
        const r = evalNum(node.right, i);
        if (!Number.isFinite(l) || !Number.isFinite(r)) return false;
        switch (node.op) {
          case '>':
            return l > r;
          case '<':
            return l < r;
          case '>=':
            return l >= r;
          case '<=':
            return l <= r;
          case '==':
            return l === r;
          default:
            throw new Error(`Unreachable comparator '${node.op}'`);
        }
      }
    }
  }

  return { evalBool };
}

/** Walks an AST collecting every function call's minimum-history requirement. */
function collectMinHistory(node: BoolNode | NumNode): number {
  switch (node.kind) {
    case 'call':
      return FUNCTION_SPECS[node.name].minHistory(node.args);
    case 'price':
      return node.offset;
    case 'coalesce':
      return Math.max(collectMinHistory(node.a), collectMinHistory(node.b));
    case 'unary':
      return collectMinHistory(node.expr);
    case 'binary':
      return Math.max(collectMinHistory(node.left), collectMinHistory(node.right));
    case 'compare':
      return Math.max(collectMinHistory(node.left), collectMinHistory(node.right));
    case 'and':
    case 'or':
      return Math.max(0, ...node.clauses.map(collectMinHistory));
    case 'not':
      return collectMinHistory(node.expr);
    default:
      return 0;
  }
}

export type IndicatorKind = 'overlay' | 'oscillator';

// overlay: same units/scale as price, so it can be drawn directly on the
// candlestick pane. oscillator: its own scale (RSI is 0-100, MACD is a
// small price-difference number), so it needs a separate pane - drawing it
// on the price pane would just look like a flat useless line. Used by the
// chart's "show simulation" indicator overlay (GET /api/strategy-indicators).
const FUNCTION_KIND: Record<string, IndicatorKind> = {
  sma: 'overlay',
  ema: 'overlay',
  bollinger_upper: 'overlay',
  bollinger_lower: 'overlay',
  donchian_high: 'overlay',
  donchian_low: 'overlay',
  pdh: 'overlay',
  pdl: 'overlay',
  rsi: 'oscillator',
  macd_line: 'oscillator',
  macd_signal: 'oscillator'
};

export interface IndicatorRef {
  name: string;
  args: number[];
  kind: IndicatorKind;
}

/** Walks an AST collecting every distinct indicator function call it references (e.g. so the chart can plot what a strategy's decision is actually based on) - deduped by name+args. */
function collectIndicatorRefs(node: BoolNode | NumNode, out: Map<string, IndicatorRef>): void {
  switch (node.kind) {
    case 'call': {
      const key = `${node.name}(${node.args.join(',')})`;
      if (!out.has(key)) out.set(key, { name: node.name, args: node.args, kind: FUNCTION_KIND[node.name] });
      return;
    }
    case 'coalesce':
      collectIndicatorRefs(node.a, out);
      collectIndicatorRefs(node.b, out);
      return;
    case 'unary':
      collectIndicatorRefs(node.expr, out);
      return;
    case 'binary':
    case 'compare':
      collectIndicatorRefs(node.left, out);
      collectIndicatorRefs(node.right, out);
      return;
    case 'and':
    case 'or':
      for (const clause of node.clauses) collectIndicatorRefs(clause, out);
      return;
    case 'not':
      collectIndicatorRefs(node.expr, out);
      return;
    default:
      return;
  }
}

// A boolean rule has no natural continuous magnitude the way e.g. the
// built-in SMA-crossover strategy's gap-based strength does - it's either
// true or it isn't. Fixed at a moderate strength so combineSignal's
// patternWeight * direction * strength still behaves sensibly relative to
// the news signal, without pretending to a precision this doesn't have.
const CUSTOM_STRATEGY_STRENGTH = 0.7;

export interface CompiledExpressionStrategy {
  detect: (candles: Candle[]) => PatternResult;
  minHistory: number;
  // Every indicator function the entry/exit expressions reference - what
  // the strategy's decisions are actually based on. See
  // GET /api/strategy-indicators, which computes these over a candle
  // series so the chart can plot them alongside a simulated run.
  indicatorRefs: IndicatorRef[];
}

/** Parses and compiles an entry/exit expression pair into a detect() function, matching PatternStrategy's shape. Throws ExpressionError on invalid syntax - call this at save time so a broken expression never reaches storage. */
export function compileExpression(entrySrc: string, exitSrc: string): CompiledExpressionStrategy {
  const entryAst = parseExpression(entrySrc);
  const exitAst = parseExpression(exitSrc);
  const minHistory = Math.max(collectMinHistory(entryAst), collectMinHistory(exitAst));
  const refsByKey = new Map<string, IndicatorRef>();
  collectIndicatorRefs(entryAst, refsByKey);
  collectIndicatorRefs(exitAst, refsByKey);
  const indicatorRefs = [...refsByKey.values()];

  function detect(candles: Candle[]): PatternResult {
    // +1: crosses_above/below need bar i-1 as well as i.
    if (candles.length < minHistory + 1) {
      return { type: 'none', direction: 0, strength: 0, detail: `Not enough history yet (need ${minHistory + 1}+ candles).` };
    }
    const { evalBool } = buildEvaluator(candles);
    const i = candles.length - 1;
    if (evalBool(entryAst, i)) {
      return { type: 'custom_expression_entry', direction: 1, strength: CUSTOM_STRATEGY_STRENGTH, detail: `Entry expression matched: ${entrySrc}` };
    }
    if (evalBool(exitAst, i)) {
      return { type: 'custom_expression_exit', direction: -1, strength: CUSTOM_STRATEGY_STRENGTH, detail: `Exit expression matched: ${exitSrc}` };
    }
    return { type: 'none', direction: 0, strength: 0, detail: 'No custom expression signal this cycle.' };
  }

  return { detect, minHistory, indicatorRefs };
}
