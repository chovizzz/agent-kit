/**
 * 吞吐门槛按机器校准。
 *
 * 绝对门槛 1 MB/s 在慢机(或 SMT 邻居忙)上会因硬件速度而红,与脱敏器是否变慢无关。
 * 做法:同进程先跑一段固定的纯 JS 基准(CPU 时间,取最快),与参考机的基准耗时相比:
 *   门槛 = 1 MB/s × min(1, REF_BENCH_MS / 本机基准耗时)
 * 在参考速度及更快的机器上门槛恒为 1 MB/s;更慢的机器按比例放宽,没有独立保底下限。
 */

/** 门槛基线(MB/s):参考速度及更快的机器上就是这个值。 */
export const BASE_MIN_MBPS = 1;

/**
 * 参考机上基准的 CPU 毫秒数(benchCpuMs 取 7 次最快)。
 * 来源(验证机集群实测,同进程先测基准再测 apply,各取最快):较快机上基准最快约 33ms 时 apply 约 1.13 MB/s;
 * 较慢机上基准约 68ms 时 apply 约 0.93~1.0 MB/s;基准耗时 x apply 吞吐的乘积在各机多次实测中落在 31~87(多数 45~70)。
 * 取 30 = 实测最低乘积略低一档:门槛 = REF/本机基准耗时,等价于要求「基准耗时 x 吞吐 >= 30」,
 * 即比实测最差的一次还留约 4% 余量。
 * 定位:防灾难性回退的**绝对下限**,不承诺相对本机基线的固定倍数。实际能抓的倍数 = 本机吞吐 / 门槛,
 * 随机器而异:慢机多数约 1.5~2.3 倍(实测最差样本只约 1.03 倍);快机门槛封顶 1 MB/s,吞吐 7~8 MB/s 时要慢约 8 倍才红(验证机与 CI 实测,
 * 基准耗时 x 吞吐的乘积最高见到约 143)。抓小幅回退需要专门的相对基准,不在本闸范围。
 * failclosed 的负例按本机实测基线与门槛注入变慢到门槛一半,验证计量链路;另有用例钉住本常量、BASE_MIN_MBPS、
 * 基准工作量 BENCH_SPEC 与「取最快」聚合(改任一项都会改变有效门槛,须同步重标本常量)。
 */
export const REF_BENCH_MS = 30;

const cpuMs = (): number => {
  const c = process.cpuUsage();
  return (c.user + c.system) / 1000;
};

/** 固定的纯 JS 基准:正则替换 + 切分 + 拼接,与脱敏器的负载形态同类(字符串与正则为主)。工作量固定、与被测代码无关。 */
/** 基准工作量:改动任一项都会改变基准耗时、从而改变有效门槛,必须同步重标 REF_BENCH_MS(有用例钉住) */
export const BENCH_SPEC = Object.freeze({ unitRepeat: 1500, rounds: 12, samples: 7 });

/** 多次采样取最快(最小 CPU 毫秒):滤掉邻居进程造成的抖动。改成均值或最大值会放松门槛(有用例钉住) */
export function fastest(samples: readonly number[]): number {
  let best = Infinity;
  for (const x of samples) best = Math.min(best, x);
  return best;
}

function benchOnce(): number {
  const unit = 'alpha 12:34:56 path/to/file.ts token_abc v1.2.3 配置 key=value\n';
  const text = unit.repeat(BENCH_SPEC.unitRepeat);
  const t0 = cpuMs();
  let acc = 0;
  for (let i = 0; i < BENCH_SPEC.rounds; i++) {
    acc += text.replace(/[a-z]+_?[a-z]*/g, (m) => (m.length > 3 ? '#' : m)).length;
    acc += text.split(/[\s:/=]+/).length;
    acc += text.match(/\d+/g)?.length ?? 0;
  }
  if (acc < 0) throw new Error('unreachable');
  return cpuMs() - t0;
}

export function benchCpuMs(): number {
  benchOnce(); // 预热
  const samples: number[] = [];
  for (let i = 0; i < BENCH_SPEC.samples; i++) samples.push(benchOnce());
  return fastest(samples);
}

/** 本机门槛(MB/s):参考速度及更快 => BASE_MIN_MBPS;更慢 => 按基准耗时之比放宽。 */
export function thresholdMBps(localBenchMs: number, refBenchMs: number = REF_BENCH_MS): number {
  if (
    !(refBenchMs > 0) ||
    !(localBenchMs > 0) ||
    !Number.isFinite(localBenchMs) ||
    !Number.isFinite(refBenchMs)
  )
    throw new Error('基准耗时必须为有限正数');
  return BASE_MIN_MBPS * Math.min(1, refBenchMs / localBenchMs);
}

/** 对 apply 跑 reps 次(CPU 时间),返回最快的 MB/s;调用方负责预热。取最快是为了滤掉 SMT / 邻居进程造成的 CPU 时间抖动。 */
export function bestMBps(apply: (t: string) => unknown, text: string, reps = 5): number {
  let best = 0;
  for (let i = 0; i < reps; i++) {
    const c0 = process.cpuUsage();
    apply(text);
    const c = process.cpuUsage(c0);
    best = Math.max(best, text.length / 1e6 / Math.max((c.user + c.system) / 1e6, 1e-6));
  }
  return best;
}

/** 空转直到本进程 CPU 时间前进 ms 毫秒(负例里模拟"脱敏器变慢")。 */
export function burnCpuMs(ms: number): void {
  const t0 = cpuMs();
  while (cpuMs() - t0 < ms) {
    /* 空转 */
  }
}
