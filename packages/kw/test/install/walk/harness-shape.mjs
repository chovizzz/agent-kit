// KW7 7b 走通脚本的形状检查(CONTRACT §21.9「容器与网络约束」,M-DIST-HARNESS-SHAPE)。纯函数,零 IO。
// 验证机是共用的:不建删网络、不发布端口、不提权、不动内核模块、不 prune,只删带本次前缀的对象。

/** 去掉注释行(`#` 开头)并把反斜杠续行拼成一行。 */
export function logicalLines(/** @type {string} */ text) {
  const out = [];
  let cur = '';
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (cur === '' && (l.startsWith('#') || l === '')) continue;
    if (l.endsWith('\\')) {
      cur += l.slice(0, -1) + ' ';
      continue;
    }
    out.push(cur + l);
    cur = '';
  }
  if (cur !== '') out.push(cur);
  return out;
}

/** 任何位置都不许出现的字样(注释除外)。 */
const FORBIDDEN = Object.freeze([
  [/\bnetwork\s+(create|rm|remove|connect|disconnect|prune)\b/, 'network_admin'],
  [/\b(system|volume|image|container|builder|buildx|network)\s+prune\b/, 'prune'],
  [/--privileged\b/, 'privileged'],
  [/--cap-add\b/, 'cap_add'],
  [/--device\b/, 'device'],
  [/\b(modprobe|insmod|rmmod)\b/, 'kernel_module'],
  [/--publish(-all)?\b/, 'publish'],
  [/(^|\s)--net(=|\s)/, 'net_flag'],
  [/\bip\s+link\b|\bbrctl\b|\biptables\b/, 'host_network'],
]);

const isDockerLine = (/** @type {string} */ l) =>
  /(^|[\s;&|(])("\$DOCKER"|\$DOCKER|docker)\s/.test(l);

/**
 * @param {string} text 脚本或 Dockerfile 全文
 * @returns {string[]} 违例
 */
export function harnessShapeViolations(text) {
  const out = [];
  const lines = logicalLines(text);
  for (const l of lines) {
    // MUTATION-ANCHOR: M-DIST-HARNESS-SHAPE(跳过字样检查 -> 加 -p / --privileged / network create 的脚本不判红)
    for (const [re, id] of FORBIDDEN)
      if (/** @type {RegExp} */ (re).test(l)) out.push(`${id}: ${l}`);
    if (!isDockerLine(l)) continue;
    if (/(^|\s)-[pP](\s|$)|(^|\s)-p[0-9]/.test(l)) out.push(`publish: ${l}`);
    for (const m of l.matchAll(/--network(?:=|\s+)(\S+)/g))
      if (!/^"?container:\$\{?C_[A-Z0-9_]+\}?"?$/.test(m[1])) out.push(`network_mode: ${l}`);
    // 删除类命令只许在 cleanup 的循环里对登记过的名字做(见下)
    if (/\s(rm|rmi)\s|\svolume\s+rm\b/.test(l) && !/"\$r"\s*(>|$|\|)/.test(l))
      out.push(`unowned_remove: ${l}`);
  }
  return out;
}

/**
 * run.sh 的清理约束:对象名都经 `own` 登记,`own` 先核前缀;清理只遍历登记表。
 * @param {string} text run.sh 全文
 */
export function cleanupViolations(text) {
  const out = [];
  if (!/MUTATION-ANCHOR: M-DIST-HARNESS-SHAPE-OWN/.test(text)) out.push('own_anchor_missing');
  const own = /\nown\(\) \{\n([\s\S]*?)\n\}\n/.exec(text);
  if (own === null) out.push('own_missing');
  else if (!/case "\$2" in\s*\n\s*"\$PFX"-\*\) ;;/.test(own[1]))
    out.push('own_prefix_guard_missing');
  if (!/\btrap cleanup EXIT\b/.test(text)) out.push('trap_missing');
  if (!/^PFX="kw-walk-\$\{?SUFFIX\}?"$/m.test(text)) out.push('prefix_shape');
  return out;
}

/**
 * `new_files` 的哨兵检查(空清单或列不全时「零新增文件」不得空过):先写哨兵、再列清单、清单里须有哨兵否则 fail,
 * 次序固定。只读脚本文本,不起容器。
 * @param {string} text
 */
export function sentinelViolations(text) {
  const body = /^new_files\(\) \{\n([\s\S]*?)^\}/m.exec(text)?.[1];
  if (body === undefined) return ['new_files_missing'];
  // 按逻辑行看:注释里提到列清单不算
  const lines = logicalLines(body).map((l) => l.trim());
  const touch = lines.findIndex((l) =>
    /^"\$DOCKER" exec .* touch \/tmp\/\.kw-walk-sentinel /.test(l),
  );
  const list = lines.findIndex((l) => /walk-scan\.mjs since /.test(l));
  const check = lines.findIndex((l) =>
    /^grep -qx '\/tmp\/\.kw-walk-sentinel' "\$2" \|\| fail /.test(l),
  );
  const out = [];
  if (touch < 0) out.push('sentinel_not_written');
  if (list < 0) out.push('listing_missing');
  if (check < 0) out.push('sentinel_not_checked');
  if (touch >= 0 && list >= 0 && touch > list) out.push('sentinel_written_late');
  if (check >= 0 && list >= 0 && check < list) out.push('sentinel_checked_early');
  return out;
}
