/** 存储布局(§11.1)。S = storage.local.root。 */
export const layout = (root: string) => ({
  root,
  releases: `${root}/releases`,
  release: (id: string) => `${root}/releases/${id}`,
  current: `${root}/current`,
  journal: `${root}/journal.jsonl`,
  lock: `${root}/.lock`,
  leases: `${root}/leases`,
});
export type Layout = ReturnType<typeof layout>;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const isSafeId = (s: string): boolean => ID_RE.test(s) && !s.startsWith('.');
const NONCE_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const isSafeNonce = (s: string): boolean => NONCE_RE.test(s);
