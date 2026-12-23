// KW6 6a3 ssh harness 的原始存储读写(原始存储断言与篡改用,不是被测代码)。一份实现两处用:
//  - ssh-loopback:测试进程内直接调用(远端目录就在本机);
//  - ssh-sshd:一次性容器里由 raw-store-serve.mjs 常驻执行(存放目录在容器内的命名卷上,宿主机看不到),
//    测试进程经 `docker exec -i` 的标准输入输出逐行发请求。
// 只依赖 node:fs / node:path;所有路径相对构造时给的根目录,不许绝对路径、空段、`.`、`..`。
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

/** 操作名的封闭表(容器侧按它分派;宿主侧按它生成异步桩)。 */
export const RAW_OPS = Object.freeze([
  'mkdtemp',
  'init',
  'read',
  'tree',
  'list',
  'write',
  'remove',
  'snapshot',
  'rmtree',
]);

const PREFIX = /^[a-z][a-z-]{0,31}$/;

export function rawStoreOps(root) {
  if (typeof root !== 'string' || !root.startsWith('/')) throw new Error('raw-store: root');
  const at = (rel) => {
    if (typeof rel !== 'string' || rel === '' || rel.startsWith('/'))
      throw new Error('raw-store: rel');
    if (rel.split('/').some((s) => s === '' || s === '.' || s === '..'))
      throw new Error('raw-store: rel');
    return join(root, rel);
  };
  const text = (v) => {
    if (typeof v !== 'string') throw new Error('raw-store: text');
    return v;
  };
  const walk = (dir, rel = '') => {
    const here = rel === '' ? dir : join(dir, rel);
    return readdirSync(here).flatMap((n) => {
      const r = rel === '' ? n : `${rel}/${n}`;
      return statSync(join(dir, r)).isDirectory() ? walk(dir, r) : [r];
    });
  };
  /** 沿相对路径各级(存在的)加 u+w:被只读封存的版本目录篡改前用。 */
  const unlock = (rel) => {
    let cur = root;
    for (const seg of rel.split('/')) {
      cur = join(cur, seg);
      if (existsSync(cur)) chmodSync(cur, statSync(cur).mode | 0o200);
    }
  };
  const forceRemove = (p) => {
    if (!existsSync(p)) return;
    const fix = (q) => {
      if (statSync(q).isDirectory()) {
        chmodSync(q, 0o700);
        for (const n of readdirSync(q)) fix(join(q, n));
      }
    };
    fix(p);
    rmSync(p, { recursive: true, force: true });
  };
  return {
    /** 根下新建一个空目录(0700),返回它的名字。 */
    mkdtemp(prefix) {
      if (typeof prefix !== 'string' || !PREFIX.test(prefix)) throw new Error('raw-store: prefix');
      const p = mkdtempSync(join(root, prefix));
      chmodSync(p, 0o700);
      return basename(p);
    },
    /** 建目录(0700,父目录须在)并按给定次序写文件(0600)。 */
    init(dir, files) {
      const d = at(dir);
      mkdirSync(d, { mode: 0o700 });
      chmodSync(d, 0o700);
      if (!Array.isArray(files)) throw new Error('raw-store: files');
      for (const f of files) {
        if (!Array.isArray(f) || f.length !== 2 || /[/]/.test(text(f[0])))
          throw new Error('raw-store: files');
        writeFileSync(join(d, f[0]), text(f[1]), { mode: 0o600 });
      }
    },
    /** 文件文本;不存在 -> null。 */
    read(rel) {
      const p = at(rel);
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    },
    /** 目录下全部文件:相对路径(排序)-> 文本;目录不存在 -> null。 */
    tree(rel) {
      const d = at(rel);
      if (!existsSync(d)) return null;
      return Object.fromEntries(
        walk(d)
          .sort()
          .map((p) => [p, readFileSync(join(d, p), 'utf8')]),
      );
    },
    list(rel) {
      return readdirSync(at(rel));
    },
    /** 写文件;`unlocked` 为真时先沿路径各级加 u+w。 */
    write(rel, body, unlocked) {
      if (unlocked === true) unlock(rel);
      writeFileSync(at(rel), text(body));
    },
    /** 删除(递归、缺失不报错);`unlocked` 为真时先沿路径各级加 u+w。 */
    remove(rel, unlocked) {
      if (unlocked === true) unlock(rel);
      rmSync(at(rel), { recursive: true, force: true });
    },
    /** 一层快照:`.` = 目录权限,子目录 = `dir`,文件 = `f<权限>:<文本>`;目录不存在 -> {}。 */
    snapshot(rel) {
      const d = at(rel);
      let names;
      try {
        names = readdirSync(d).sort();
      } catch {
        return {};
      }
      const out = { '.': `d${(statSync(d).mode & 0o777).toString(8)}` };
      for (const n of names) {
        const st = statSync(join(d, n));
        out[n] = st.isDirectory()
          ? 'dir'
          : `f${(st.mode & 0o777).toString(8)}:${readFileSync(join(d, n), 'utf8')}`;
      }
      return out;
    },
    /** 删除一棵目录树(只读封存的子目录先加 u+rwx)。 */
    rmtree(rel) {
      forceRemove(at(rel));
    },
  };
}

/** 按封闭表分派一条请求 `{op, args}`;未知操作或形状不符即抛错。 */
export function dispatchRaw(ops, req) {
  if (req === null || typeof req !== 'object') throw new Error('raw-store: request');
  const { op, args } = req;
  if (!RAW_OPS.includes(op) || !Array.isArray(args)) throw new Error('raw-store: request');
  return ops[op](...args);
}
