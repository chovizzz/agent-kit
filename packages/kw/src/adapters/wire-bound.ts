/**
 * 红提交骨架(S5.3b-1):类型正确、行为未实现。实现见绿提交。
 */
export const WIRE_OVERHEAD_BYTES = 1024;

export function jsonBytes(_s: string): number {
  throw new Error('not_implemented');
}

export function wireInputUpperBound(
  _wireVersion: string,
  _models: readonly string[],
  _req: { system: string; user: string },
): number {
  throw new Error('not_implemented');
}
