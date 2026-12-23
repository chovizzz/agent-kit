// KW6 6a3 ssh-sshd:一次性容器里常驻的原始存储读写进程(只由 test/sshd/run.sh 构建进镜像,测试进程经
// `docker exec -i` 启动)。每行一条请求 `{id, op, args}`,按到达次序逐条同步执行,每条回一行
// `{id, ok: true, value}` 或 `{id, ok: false, error}`。标准输入结束后自然退出。argv: <根目录>
import { createInterface } from 'node:readline';
import { dispatchRaw, rawStoreOps } from './raw-store.mjs';

const ops = rawStoreOps(process.argv[2]);
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  let id = null;
  let out;
  try {
    const req = JSON.parse(line);
    id = Number.isSafeInteger(req?.id) ? req.id : null;
    if (id === null) throw new Error('raw-store: id');
    out = { id, ok: true, value: dispatchRaw(ops, req) ?? null };
  } catch (e) {
    out = { id, ok: false, error: `${e?.code ?? ''} ${e?.message ?? String(e)}`.trim() };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
});
