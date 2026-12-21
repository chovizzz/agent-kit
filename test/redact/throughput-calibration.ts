/**
 * 吞吐门槛按机器校准。
 *
 * 绝对门槛 1 MB/s 在慢机(或 SMT 邻居忙)上会因硬件速度而红,与脱敏器是否变慢无关。
 * 做法:同进程先跑一段固定的纯 JS 基准(CPU 时间,取最快),与参考机的基准耗时相比:
 *   门槛 = 1 MB/s × min(1, REF_BENCH_MS / 本机基准耗时)
 * 在参考速度及更快的机器上门槛恒为 1 MB/s;只对更慢的机器按比例放宽,不会低于参考换算值。
 */

/** 门槛基线(MB/s):参考速度及更快的机器上就是这个值。 */
export const BASE_MIN_MBPS = 1;

/**
 * 参考机上基准的 CPU 毫秒数(benchCpuMs 取 7 次最快)。
 * 来源(验证机集群实测,同进程先测基准再测 apply,各取最快):较快机上基准最快约 33ms 时 apply 约 1.13 MB/s;
 * 较慢机上基准约 68ms 时 apply 约 0.93~1.0 MB/s;基准耗时 x apply 吞吐的乘积在各机多次实测中落在 31~87(多数 45~70)。
 * 取 30 = 实测最低乘积略低一档:门槛 = REF/本机基准耗时,等价于要求「基准耗时 x 吞吐 >= 30」,
 * 即比实测最差的一次还留约 4% 余量。
 * 保证范围:能抓住相对本机基线 3 倍及以上的变慢(慢 3 倍判红 ⇔ 基准耗时 x 吞吐 < 90,实测最高 87);
 * 抓不住 2 倍以内的变慢——这是基准与 apply 相关性有限(乘积 31~87 的波动)的代价,门槛不能再收紧否则慢机误红。
 * failclosed 的负例按本机实测基线慢 3 倍断言判红,门槛被放松就会变红。
 */
export const REF_BENCH_MS = 30;

const cpuMs = (): number => {
  const c = process.cpuUsage();
  return (c.user + c.system) / 1000;
};

/** 固定的纯 JS 基准:正则替换 + 切分 + 拼接,与脱敏器的负载形态同类(字符串与正则为主)。工作量固定、与被测代码无关。 */
function benchOnce(): number {
  const unit = 'alpha 12:34:56 path/to/file.ts token_abc v1.2.3 配置 key=value\n';
  const text = unit.repeat(1500);
  const t0 = cpuMs();
  let acc = 0;
  for (let i = 0; i < 12; i++) {
    acc += text.replace(/[a-z]+_?[a-z]*/g, (m) => (m.length > 3 ? '#' : m)).length;
    acc += text.split(/[\s:/=]+/).length;
    acc += text.match(/\d+/g)?.length ?? 0;
  }
  if (acc < 0) throw new Error('unreachable');
  return cpuMs() - t0;
}

export function benchCpuMs(): number {
  benchOnce(); // 预热
  let best = Infinity;
  for (let i = 0; i < 7; i++) best = Math.min(best, benchOnce());
  return best;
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
