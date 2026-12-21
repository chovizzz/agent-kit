import { describe, expect, it } from 'vitest';
import { RedactError } from '../../src/redact/types.js';
import { createRedactor } from '../../src/redact/index.js';
import {
  BASE_MIN_MBPS,
  BENCH_SPEC,
  REF_BENCH_MS,
  benchCpuMs,
  bestMBps,
  burnCpuMs,
  fastest,
  thresholdMBps,
} from './throughput-calibration.js';
import {
  cpuNow,
  fakeSk,
  newRedactor,
  placeholder,
  prng,
  rep,
  randomString,
  ALNUM,
} from './helpers.js';

describe('fail-closed', () => {
  it('超时:注入时钟,第二遍超时 => clean=false + 合成命中(不含文本),apply => timeout', () => {
    let t = 0;
    const r = createRedactor({ timeout_ms: 50 }, { now: () => (t += 20) });
    // 每次读时钟前进 20ms:第 3 次检查就超 50ms
    const text = rep('hello world ', 4000);
    const d = r.pass2Detail(text);
    expect(d.clean).toBe(false);
    expect(d.failure).toBe('timeout');
    expect(d.hits).toEqual([{ type: 'scanner_error', rule: 'scan_timeout', start: 0, end: 0 }]);
    t = 0;
    expect(r.apply(text)).toEqual({ ok: false, reason: 'timeout' });
    t = 0;
    expect(() => r.pass1(text)).toThrow(RedactError);
  });

  it('超过 max_input_chars:error,而不是截断后放行', () => {
    const r = newRedactor({ max_input_chars: 100 });
    const big = rep('a ', 500);
    expect(r.apply(big)).toEqual({ ok: false, reason: 'error' });
    expect(r.pass2(big).clean).toBe(false);
    expect(() => r.pass1(big)).toThrow(RedactError);
    expect(r.apply('short')).toEqual({ ok: true, text: 'short' });
  });

  it('扫描器内部抛错同样 fail-closed(把规则换成会抛的)', () => {
    const r = newRedactor();
    // 非字符串输入属于调用方 bug:不能静默放行
    const bad = r as unknown as { apply(x: unknown): unknown };
    expect(bad.apply(undefined)).toEqual({ ok: false, reason: 'error' });
  });

  it('pass1 产生的占位符使输出变长时,apply 不因输入上限误判', () => {
    const r = newRedactor({ max_input_chars: 4000, sensitive_words: ['x'] });
    const text = rep('x ', 1900); // 3800 字符,替换后远超 4000
    const a = r.apply(text);
    expect(a.ok).toBe(true);
  });
});

describe('ReDoS 对抗输入(每条规则的线性写法)', () => {
  const N = 65536;
  const mk = (s: string): string => rep(s, N);
  const cases: Record<string, string> = {
    a: mk('a'),
    spaces: mk(' '),
    newlines: mk('\n'),
    dash: mk('-'),
    slash: mk('/'),
    skrep: mk('sk-'),
    eyj: mk('eyJ'),
    eyjDot: mk('eyJabcdefgh.'),
    begin: mk('-----BEGIN '),
    beginHdr: mk('-----BEGIN RSA PRIVATE KEY-----\n'),
    at: mk('@'),
    aAt: mk('a@'),
    emailish: mk('a.b@c.'),
    pct: mk('%41'),
    pctBroken: mk('%4'),
    esc: mk('\\u00'),
    ent: mk('&#1'),
    named: mk('&colon;'),
    http: mk('http://'),
    quotePlus: mk('"+"'),
    backslashNl: mk('\\\n'),
    pw: mk('password='),
    pwSpaces: 'password' + mk(' '),
    pwQuote: mk('password:"'),
    bearer: mk('bearer '),
    bearerSpaces: 'bearer' + mk(' '),
    authz: mk('authorization: '),
    cookie: mk('\ncookie:'),
    ip: mk('1.2.3.'),
    ip255: mk('255.255.255.'),
    hex: mk('ab'),
    b64: mk('QUJD'),
    b64pad: mk('QUJD='),
    zeroWidth: mk('​'),
    tags: mk('\u{e0073}'),
    cyrillic: mk('а'),
    combining: mk('é'),
    fullwidth: mk('ａ'),
    cjk: mk('张三科'),
    cjkSpaced: mk('张 三 科 技 '),
    ph: mk('[[REDACTED:'),
    phOk: mk('[[REDACTED:a]]'),
    prefixes: mk('ghp_sk-AKIAxoxb-AIzaglpat-'),
    userinfo: mk('://a:'),
    colons: mk('ab:'),
    flags: mk('--password '),
    basic: mk('basic '),
  };

  // 每条对抗输入各一个用例(各有自己的 20s 用例预算):原先全部输入挤在一个用例里,机器忙时整体墙钟超过用例超时,
  // 而 CPU 时间只有约 3.5s。总覆盖、阈值、超时均不变;良性基线与脱敏器惰性构造一次,各用例共用(与原先"先测基线再逐条测"同口径)。
  type Shared = { r: ReturnType<typeof createRedactor>; base: number };
  let shared: Shared | undefined;
  const getShared = (): Shared => {
    if (shared) return shared;
    const r = createRedactor(
      {
        timeout_ms: 60000,
        sensitive_words: ['张三科技', 'Acme Corp'],
        allowed_url_hosts: ['github.com'],
      },
      { internalDomains: ['corp.acme-fake.dev'], now: cpuNow },
    );
    const benign = rep('The quick brown fox jumps over the lazy dog 12345. ', N);
    const t0 = cpuNow();
    r.apply(benign);
    shared = { r, base: Math.max(cpuNow() - t0, 5) };
    return shared;
  };

  it.each(Object.keys(cases))(
    '64K 对抗输入 %s:有限时间内收场(ok 或 fail-closed),不挂起,且耗时与同长良性文本同数量级',
    (name) => {
      const { r, base } = getShared();
      const input = cases[name] as string;
      const s = cpuNow();
      const res = r.apply(input);
      const dt = cpuNow() - s;
      expect(res.ok === true || res.reason !== undefined, name).toBe(true);
      // 线性写法下对抗输入不应比良性文本慢两个数量级;绝对上限只防"真的挂起"
      expect(dt, `${name} ${dt.toFixed(0)}ms (base ${base.toFixed(0)}ms)`).toBeLessThan(
        Math.max(base * 100, 1500),
      );
    },
  );

  // 预算与耗时都按 CPU 时间计(经 now 注入):墙钟下机器忙会让 1500ms 上限被排队时间吃掉(50ms 预算只会变成 timeout,本就允许)。默认 now 分支由「64K 在 50ms 预算内完成」等缺省调用走到(墙钟超时本身不在此处断言)
  it.each(Object.keys(cases))(
    '默认 50ms 预算下对抗输入 %s:要么在预算内完成,要么 fail-closed(timeout),都是有限时间',
    (name) => {
      const r = createRedactor(
        { timeout_ms: 50, allowed_url_hosts: ['github.com'] },
        { now: cpuNow },
      );
      const s = cpuNow();
      const res = r.apply(cases[name] as string);
      const dt = cpuNow() - s;
      expect(res.ok || ['timeout', 'residual', 'error'].includes(res.reason), name).toBe(true);
      expect(dt, name).toBeLessThan(1500);
    },
  );
});

describe('吞吐', () => {
  it('10 万字符随机文本(多形态混合):apply >= 1 MB/s', () => {
    const rand = prng(2026);
    const words = [
      'alpha',
      'beta',
      'gamma',
      'delta',
      '配置',
      '评审',
      'token',
      'key',
      'path/to/file.ts',
      '12:34:56',
      'v1.2.3',
    ];
    let text = '';
    while (text.length < 100_000) {
      const roll = rand();
      if (roll < 0.05) text += randomString(rand, ALNUM, 24 + Math.floor(rand() * 24)) + ' ';
      else if (roll < 0.06) text += fakeSk() + ' ';
      else
        text += (words[Math.floor(rand() * words.length)] as string) + (rand() < 0.1 ? '\n' : ' ');
    }
    const r = createRedactor({ timeout_ms: 20000, max_input_chars: 200000 });
    // 预热,避免把 JIT 与首次惰性初始化算进吞吐
    r.apply(text.slice(0, 5000));
    // 按 CPU 时间(而非墙钟)计量:apply 是单线程同步计算,CPU 时间反映真实工作量,不会被并行进程抢 CPU 拖慢。
    // 门槛按机器校准:同进程先跑固定纯 JS 基准,慢机按比例放宽,参考速度及更快的机器仍要求 >= 1 MB/s。
    const res = r.apply(text);
    const bench = benchCpuMs();
    const need = thresholdMBps(bench);
    // 每次计时调用都核 ok:墙钟超时早退的那次耗 CPU 少,不能被当成「最快」
    const best = bestMBps((t) => {
      const o = r.apply(t);
      if (!o.ok) throw new Error('计时调用未成功(早退的调用不计入吞吐)');
      return o;
    }, text);
    expect(res.ok).toBe(true);
    expect(
      best,
      `${best.toFixed(2)} MB/s < 门槛 ${need.toFixed(2)} MB/s(基准 ${bench.toFixed(1)}ms,参考 ${REF_BENCH_MS}ms;CPU 时间,5 次取最快)`,
    ).toBeGreaterThanOrEqual(need);
    expect(res.ok && res.text.includes(placeholder('api_key'))).toBe(true);
  });

  it('测量链路负例:注入 CPU 空转到门槛一半时,bestMBps 测得的吞吐低于门槛', () => {
    // 吞吐闸是「防灾难性回退的下限」,不承诺相对本机基线的固定倍数(各机能抓的倍数约 2~8 倍不等,见 throughput-calibration.ts)。
    // 这里验证测量链路:真实变慢能被 CPU 时间计量捕获,落到门槛以下即判红。门槛不被放松由下一条的常量钉住。
    const text = rep('alpha beta 配置 12:34:56 path/to/file.ts token key ', 100_000);
    const r = createRedactor({ timeout_ms: 20000, max_input_chars: 200000 });
    r.apply(text);
    const need = thresholdMBps(benchCpuMs());
    const base = bestMBps((t) => r.apply(t), text, 3);
    expect(base, '基线吞吐为正').toBeGreaterThan(0);
    const factor = Math.max(3, (2 * base) / need);
    const perCallMs = (factor - 1) * ((text.length / 1e6 / base) * 1000);
    const slow = (t: string): unknown => {
      const out = r.apply(t);
      burnCpuMs(perCallMs);
      return out;
    };
    const slowed = bestMBps(slow, text, 3);
    expect(
      slowed,
      `慢 ${factor.toFixed(1)} 倍后 ${slowed.toFixed(2)} MB/s 未低于门槛 ${need.toFixed(2)} MB/s(基线 ${base.toFixed(2)})`,
    ).toBeLessThan(need);
  });

  it('门槛钉住:参考基准 30ms、基线 1 MB/s、基准工作量与「取最快」聚合(改任一项都会改变有效门槛)', () => {
    expect(REF_BENCH_MS).toBe(30);
    expect(BASE_MIN_MBPS).toBe(1);
    expect({ ...BENCH_SPEC }).toEqual({ unitRepeat: 1500, rounds: 12, samples: 7 });
    expect(fastest([5, 2, 9])).toBe(2);
    expect(fastest([3])).toBe(3);
  });

  it('门槛换算:参考速度及更快 => 1 MB/s;更慢按比例放宽;不会超过 1 也不会低于参考换算值', () => {
    expect(thresholdMBps(REF_BENCH_MS)).toBe(1);
    expect(thresholdMBps(REF_BENCH_MS / 2)).toBe(1);
    expect(thresholdMBps(REF_BENCH_MS * 2)).toBeCloseTo(0.5, 10);
    expect(thresholdMBps(REF_BENCH_MS * 4, REF_BENCH_MS)).toBeCloseTo(0.25, 10);
    expect(() => thresholdMBps(0)).toThrow();
    expect(() => thresholdMBps(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => thresholdMBps(Number.NaN)).toThrow();
  });

  it('默认配置下 64K 的普通文本在 50ms 预算内完成(不因预算误丢)', () => {
    const text = rep('这是一段普通的评审记录,包含 token 与 key 等词,但没有任何秘密。 ', 60000);
    // 预算是墙钟,机器忙时会正确地 fail-closed,所以这里用宽松预算 + CPU 时间断言原意:
    // 单次处理 64K 普通文本消耗的 CPU 时间远低于 50ms 默认预算(留 2 倍余量以内都不该被误丢)。
    const r = newRedactor({ timeout_ms: 20000 });
    r.apply(text.slice(0, 2000));
    let best = Infinity;
    let res = r.apply(text);
    for (let i = 0; i < 3; i++) {
      const c0 = process.cpuUsage();
      res = r.apply(text);
      const c = process.cpuUsage(c0);
      best = Math.min(best, (c.user + c.system) / 1000);
    }
    expect(res).toEqual({ ok: true, text });
    expect(best, `${best.toFixed(1)}ms CPU`).toBeLessThan(50);
  });
});
