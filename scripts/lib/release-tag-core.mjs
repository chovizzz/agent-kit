// RED STUB(全放行):只为留红证据,下一提交替换为真实现。
export const TAG_CODES = Object.freeze([]);
export async function releaseTag({ tag, sha, ports }) {
  const id = await ports.git.createTag(tag, sha);
  await ports.git.pushTag(tag);
  return { ok: true, tagged: true, pushed: true, warnings: [], id };
}
