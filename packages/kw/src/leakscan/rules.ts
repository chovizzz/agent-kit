import { LEAK_RULES_VERSION, leakFail } from './types.js';

/**
 * 流式通用规则(CONTRACT §19.17):在**字节**上的增量状态机,与 `scan/scanner.ts` 内置规则逐条对应(不复用其 `scan(text)`,
 * 也不改它)。每条规则只在需要的前缀 / 最小长度达到时即报,不等结尾边界:比旧规则宽(只增误报,不增漏报)。
 * 状态跨块保留,分块方式不影响结果。边界只按 ASCII 词字符判 `\b`,非 ASCII 字节视为非词字符。
 * 命中位置(`offset`)= 命中最后一个字节的位置(0 起)。
 */
export const LEAK_RULE_IDS = Object.freeze([
  'aws_key',
  'gh_token',
  'slack_token',
  'api_key_sk',
  'google_key',
  'pem_block',
  'auth_header',
] as const);

type Emit = (ruleId: string, offset: number) => void;

interface RuleMachine {
  feed(b: number, off: number, prevWord: boolean, emit: Emit): void;
  end(emit: Emit): void;
}

const isDigit = (b: number): boolean => b >= 0x30 && b <= 0x39;
const isUpper = (b: number): boolean => b >= 0x41 && b <= 0x5a;
const isLowerCh = (b: number): boolean => b >= 0x61 && b <= 0x7a;
const isWord = (b: number): boolean => isDigit(b) || isUpper(b) || isLowerCh(b) || b === 0x5f;
const lc = (b: number): number => (isUpper(b) ? b + 32 : b);
const bytesOf = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));
const oneOf =
  (s: string) =>
  (b: number): boolean =>
    s.includes(String.fromCharCode(b));
const alnum = (b: number): boolean => isDigit(b) || isUpper(b) || isLowerCh(b);

/** 固定长度:前缀(多选)+ 固定个数的类字符 + 右边界(`\b` 语义:末字节与下一字节词性不同)。 */
type FixedCand = { alt: number; i: number; start: number; lw: boolean };
class FixedRule implements RuleMachine {
  #c: FixedCand[] = [];
  constructor(
    private readonly id: string,
    private readonly prefixes: readonly number[][],
    private readonly bodyLen: number,
    private readonly body: (b: number) => boolean,
  ) {}
  #total(alt: number): number {
    return (this.prefixes[alt] as number[]).length + this.bodyLen;
  }
  feed(b: number, off: number, prevWord: boolean, emit: Emit): void {
    const next: FixedCand[] = [];
    for (const c of this.#c) {
      const total = this.#total(c.alt);
      if (c.i === total) {
        if (c.lw !== isWord(b)) emit(this.id, c.start + total - 1);
        continue;
      }
      const pre = this.prefixes[c.alt] as number[];
      const ok = c.i < pre.length ? b === pre[c.i] : this.body(b);
      if (!ok) continue;
      c.i++;
      if (c.i === total) c.lw = isWord(b);
      next.push(c);
    }
    if (!prevWord) {
      for (let a = 0; a < this.prefixes.length; a++) {
        if ((this.prefixes[a] as number[])[0] === b)
          next.push({ alt: a, i: 1, start: off, lw: false });
      }
    }
    this.#c = next;
  }
  end(emit: Emit): void {
    for (const c of this.#c) {
      const total = this.#total(c.alt);
      if (c.i === total && c.lw) emit(this.id, c.start + total - 1);
    }
    this.#c = [];
  }
}

/** 前缀 + 至少 min 个类字符:达到 min 即报,不等右边界。 */
type RunCand = { i: number; run: number };
class PrefixRunRule implements RuleMachine {
  #c: RunCand[] = [];
  constructor(
    private readonly id: string,
    private readonly prefix: ReadonlyArray<(b: number) => boolean>,
    private readonly run: (b: number) => boolean,
    private readonly min: number,
  ) {}
  feed(b: number, off: number, prevWord: boolean, emit: Emit): void {
    const next: RunCand[] = [];
    const first = this.prefix[0] as (b: number) => boolean;
    for (const c of this.#c) {
      if (c.i < this.prefix.length) {
        if (!(this.prefix[c.i] as (b: number) => boolean)(b)) continue;
        c.i++;
        next.push(c);
      } else {
        if (!this.run(b)) continue;
        c.run++;
        // MUTATION-ANCHOR: M-LEAK-RULE-WIDER(达到最小长度即报,不等右边界)
        if (c.run >= this.min) {
          emit(this.id, off);
          continue;
        }
        next.push(c);
      }
    }
    if (!prevWord && first(b)) next.push({ i: 1, run: 0 });
    this.#c = next;
  }
  end(): void {
    this.#c = [];
  }
}

const PEM_START = bytesOf('-----BEGIN ');
const PEM_TAIL = bytesOf('PRIVATE KEY');
const pemClass = (b: number): boolean => isUpper(b) || isDigit(b) || b === 0x20;

/** PEM:出现 `-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----` 起始标记行即报(不要求结尾标记)。 */
type PemCand = { ph: number; i: number; tail: number[]; dashes: number };
class PemRule implements RuleMachine {
  #c: PemCand[] = [];
  constructor(private readonly id: string) {}
  feed(b: number, off: number, _prevWord: boolean, emit: Emit): void {
    const next: PemCand[] = [];
    for (const c of this.#c) {
      if (c.ph === 0) {
        if (b !== PEM_START[c.i]) continue;
        c.i++;
        if (c.i === PEM_START.length) c.ph = 1;
        next.push(c);
      } else if (c.ph === 1) {
        if (b === 0x2d) {
          if (c.tail.length < PEM_TAIL.length || !PEM_TAIL.every((x, k) => c.tail[k] === x))
            continue;
          c.ph = 2;
          c.dashes = 1;
          next.push(c);
        } else if (pemClass(b)) {
          c.tail.push(b);
          if (c.tail.length > PEM_TAIL.length) c.tail.shift();
          next.push(c);
        }
      } else {
        if (b !== 0x2d) continue;
        c.dashes++;
        if (c.dashes === 5) {
          emit(this.id, off);
          continue;
        }
        next.push(c);
      }
    }
    if (b === 0x2d) next.push({ ph: 0, i: 1, tail: [], dashes: 0 });
    this.#c = next;
  }
  end(): void {
    this.#c = [];
  }
}

const AUTH_PREFIX = bytesOf('authorization:');
const AUTH_SCHEMES = [bytesOf('bearer'), bytesOf('basic'), bytesOf('token')];
const isBlank = (b: number): boolean => b === 0x20 || b === 0x09;
// 旧规则 `[^\s"']`:空白(含 \v \f \r \n)与引号不算值;非 ASCII 字节一律当值(只增误报)
const isSpaceOrQuote = (b: number): boolean =>
  (b >= 0x09 && b <= 0x0d) || b === 0x20 || b === 0x22 || b === 0x27;

/** 授权头:头名 + 冒号 + 空白* + (bearer|basic|token) + 空白+ + 至少一个非空白非引号字节;大小写不分。 */
type AuthCand = { ph: number; i: number; alive: number[]; j: number };
class AuthRule implements RuleMachine {
  #c: AuthCand[] = [];
  constructor(private readonly id: string) {}
  feed(b: number, off: number, prevWord: boolean, emit: Emit): void {
    const next: AuthCand[] = [];
    const l = lc(b);
    for (const c of this.#c) {
      if (c.ph === 0) {
        if (l !== AUTH_PREFIX[c.i]) continue;
        c.i++;
        if (c.i === AUTH_PREFIX.length) c.ph = 1;
        next.push(c);
      } else if (c.ph === 1 || c.ph === 2) {
        if (c.ph === 1) {
          if (isBlank(b)) {
            next.push(c);
            continue;
          }
          c.alive = AUTH_SCHEMES.map((_, k) => k).filter(
            (k) => (AUTH_SCHEMES[k] as number[])[0] === l,
          );
          c.j = 1;
          c.ph = 2;
        } else {
          c.alive = c.alive.filter((k) => (AUTH_SCHEMES[k] as number[])[c.j] === l);
          c.j++;
        }
        if (c.alive.length === 0) continue;
        if (c.alive.some((k) => (AUTH_SCHEMES[k] as number[]).length === c.j)) c.ph = 3;
        next.push(c);
      } else if (c.ph === 3) {
        if (!isBlank(b)) continue;
        c.ph = 4;
        next.push(c);
      } else {
        if (isBlank(b)) {
          next.push(c);
          continue;
        }
        if (isSpaceOrQuote(b)) continue;
        emit(this.id, off);
      }
    }
    if (!prevWord && l === AUTH_PREFIX[0]) next.push({ ph: 0, i: 1, alive: [], j: 0 });
    this.#c = next;
  }
  end(): void {
    this.#c = [];
  }
}

type Make = () => RuleMachine;
export type LeakRuleTable = {
  readonly version: number;
  readonly rules: ReadonlyArray<{ readonly id: string; readonly make: Make }>;
};

const AWS = [bytesOf('AKIA'), bytesOf('ASIA')];
const GOOGLE = [bytesOf('AIza')];
const ucDigit = (b: number): boolean => isUpper(b) || isDigit(b);
const b64urlCls = (b: number): boolean => alnum(b) || b === 0x5f || b === 0x2d;

export const LEAK_RULE_TABLE: LeakRuleTable = Object.freeze({
  version: LEAK_RULES_VERSION,
  // MUTATION-ANCHOR: M-LEAK-RULES-FROZEN(规则描述对象逐个冻结:改默认表的 make 即可静默关掉一条规则)
  rules: Object.freeze(
    [
      { id: 'aws_key', make: () => new FixedRule('rule:aws_key', AWS, 16, ucDigit) },
      {
        id: 'gh_token',
        make: () =>
          new PrefixRunRule(
            'rule:gh_token',
            [oneOf('g'), oneOf('h'), oneOf('pousr'), oneOf('_')],
            alnum,
            36,
          ),
      },
      {
        id: 'slack_token',
        make: () =>
          new PrefixRunRule(
            'rule:slack_token',
            [oneOf('x'), oneOf('o'), oneOf('x'), oneOf('baprs'), oneOf('-')],
            (b) => alnum(b) || b === 0x2d,
            10,
          ),
      },
      {
        id: 'api_key_sk',
        make: () =>
          new PrefixRunRule('rule:api_key_sk', [oneOf('s'), oneOf('k'), oneOf('-')], b64urlCls, 20),
      },
      { id: 'google_key', make: () => new FixedRule('rule:google_key', GOOGLE, 35, b64urlCls) },
      { id: 'pem_block', make: () => new PemRule('rule:pem_block') },
      { id: 'auth_header', make: () => new AuthRule('rule:auth_header') },
    ].map((r) => Object.freeze(r)),
  ),
});

/** 一组已核对的规则;每个流各取一份独立状态。 */
export class RuleSet {
  readonly #makers: readonly Make[];
  constructor(makers: readonly Make[]) {
    this.#makers = makers;
    Object.freeze(this);
  }
  instantiate(): { feed(b: number, off: number, emit: Emit): void; end(emit: Emit): void } {
    const ms = this.#makers.map((m) => m());
    let prevWord = false;
    return {
      feed(b, off, emit): void {
        for (const m of ms) m.feed(b, off, prevWord, emit);
        prevWord = isWord(b);
      },
      end(emit): void {
        for (const m of ms) m.end(emit);
      },
    };
  }
}

/** 载入核对:版本、条数、id 集合(无重复)必须等于常量,否则 `rules_not_loaded`。 */
export function createRuleSet(table: LeakRuleTable = LEAK_RULE_TABLE): RuleSet {
  const ids = table.rules.map((r) => r.id);
  const want = [...LEAK_RULE_IDS].sort();
  const got = [...ids].sort();
  if (
    table.version !== LEAK_RULES_VERSION ||
    got.length !== want.length ||
    !want.every((x, i) => x === got[i]) ||
    !table.rules.every((r) => typeof r.make === 'function')
  )
    // MUTATION-ANCHOR: M-LEAK-RULES-LOADED(规则表版本 / 条数 / id 集合核对)
    throw leakFail('rules_not_loaded');
  return new RuleSet(table.rules.map((r) => r.make));
}

// 原型冻结:拿到 import 的调用方改不了规则机的行为(匹配器 / 规则集的实例同样冻结)
for (const c of [FixedRule, PrefixRunRule, PemRule, AuthRule, RuleSet]) Object.freeze(c.prototype);
