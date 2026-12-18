// 采集用例驱动的受控子进程:按 argv[2] 的 JSON 写出给定内容(不联网、不读真密钥)。
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cfg = JSON.parse(process.argv[2] ?? '{}');
if (typeof cfg.flag === 'string') writeFileSync(cfg.flag, 'started\n');
if (typeof cfg.stdout === 'string') process.stdout.write(cfg.stdout);
if (typeof cfg.stderr === 'string') process.stderr.write(cfg.stderr);
if (typeof cfg.echoEnv === 'string') process.stdout.write(`${process.env[cfg.echoEnv] ?? ''}\n`);
for (const [name, text] of Object.entries(cfg.dirs ?? {})) {
  const dir = process.env[name];
  if (dir === undefined) process.exit(97);
  writeFileSync(join(dir, 'note.txt'), text);
}
if (cfg.worktree !== undefined) {
  const { dir, mode } = cfg.worktree;
  const f = join(dir, 'tracked.txt');
  if (mode === 'append') appendFileSync(f, 'more\n');
  else if (mode === 'add') writeFileSync(join(dir, 'new.txt'), 'n');
  else if (mode === 'rewrite') {
    // 同长改写并恢复 mtime(整秒值,恢复后逐纳秒相等):只有监视事件能看见
    const old = readFileSync(f, 'utf8');
    writeFileSync(f, old.replace(/./g, 'z'));
    utimesSync(f, cfg.worktree.mtime, cfg.worktree.mtime);
  }
}
if (cfg.grandchild !== undefined) {
  const { ms, text } = cfg.grandchild;
  const code = `setTimeout(() => process.stdout.write(${JSON.stringify(text)}), ${ms})`;
  // 不 detached:留在本进程所在的进程组里,继承 stdout / stderr(= 两个采集文件)
  const g = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'inherit', 'inherit'] });
  process.stdout.write(`GC:${g.pid}\n`);
  g.unref();
}
if (cfg.hang === true) {
  process.stdout.write(`HUNG:${process.pid}\n`);
  // 被中止 / 被杀之前一直在;万一没人杀,30 秒后自行退出(不留孤儿)
  setTimeout(() => process.exit(0), 30000);
} else {
  process.exitCode = typeof cfg.exit === 'number' ? cfg.exit : 0;
}
