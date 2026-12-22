/**
 * 把一个大的模拟拆成多个小用例时用:每个分片只算一次,汇总用例读缓存(单独跑汇总用例时现算,结论不依赖用例顺序)。
 */
export function memo<T>(compute: (i: number) => T): (i: number) => T {
  const cache = new Map<number, T>();
  return (i) => {
    let v = cache.get(i);
    if (v === undefined) cache.set(i, (v = compute(i)));
    return v;
  };
}

export const indices = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
