#!/usr/bin/env node
// KW7 7b 走通用的回环录放桩网关(OpenAI 兼容形状,与 test/helpers/script-stub.ts 同一套应答规则,改写成不依赖
// TypeScript 与测试目录的独立文件,只在走通的成员 A 容器里跑;不进发布包)。
//   node gateway-stub.mjs <状态目录> <fake 脚本路径> <抽取模型>,<判定模型>,<整理模型>
// 访问凭据从环境变量 KW_API_KEY 读(与成员 shell 里给 kw 的是同一个变量),不经参数、不写盘、不打印。
// 只监听回环地址的随机端口;端口写到 <状态目录>/port,计数写到 <状态目录>/stats.json(不含请求内容与凭据)。
// GET /models 回模型清单(kw setup gateway 的连通检查);POST /chat/completions 按模型名分用途:
// 抽取按脚本的 user_contains 回放既录的候选,判定对请求里列出的每个字段回 supported,整理回脚本里的原文。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const LOOP = ['127', '0', '0', '1'].join('.');
const [dir, scriptPath, modelsArg] = process.argv.slice(2);
const key = process.env['KW_API_KEY'] ?? '';
if (dir === undefined || scriptPath === undefined || modelsArg === undefined || key.length < 12) {
  process.stderr.write('gateway-stub: usage or key missing\n');
  process.exit(2);
}
const [mx, mv, mc] = modelsArg.split(',');
/** @type {Record<string, string>} */
const purposeOf = { [mx]: 'extract', [mv]: 'verify', [mc]: 'curate' };
const script =
  /** @type {{ responses: Array<{ match: { purpose: string; user_contains?: string }; steps: Array<{ ok?: { text: string } }> }> }} */ (
    JSON.parse(readFileSync(scriptPath, 'utf8'))
  ).responses;
mkdirSync(dir, { recursive: true, mode: 0o700 });

const st = {
  total: 0,
  unmatched: 0,
  unauthorized: 0,
  models: 0,
  byPurpose: /** @type {Record<string, number>} */ ({}),
};
const save = () => {
  const tmp = join(dir, 'stats.json.tmp');
  writeFileSync(tmp, JSON.stringify(st) + '\n');
  renameSync(tmp, join(dir, 'stats.json'));
};

const server = createServer((req, res) => {
  /** @type {Buffer[]} */
  const parts = [];
  req.on('data', (b) => parts.push(b));
  req.on('end', () => {
    st.total++;
    const send = (/** @type {number} */ status, /** @type {unknown} */ body) => {
      save();
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['authorization'] !== `Bearer ${key}`) {
      st.unauthorized++;
      return send(401, {});
    }
    if (req.method === 'GET' && req.url === '/models') {
      st.models++;
      return send(200, {
        object: 'list',
        data: [mx, mv, mc].map((id) => ({ id, object: 'model' })),
      });
    }
    if (req.method !== 'POST' || req.url !== '/chat/completions') {
      st.unmatched++;
      return send(404, {});
    }
    /** @type {{ model: string; user: string }} */
    let q;
    try {
      const b = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const users = b.messages.filter((/** @type {{ role: string }} */ m) => m.role === 'user');
      if (users.length !== 1) throw new Error('shape');
      q = { model: String(b.model), user: String(users[0].content) };
    } catch {
      st.unmatched++;
      return send(400, {});
    }
    const purpose = purposeOf[q.model] ?? 'unknown';
    st.byPurpose[purpose] = (st.byPurpose[purpose] ?? 0) + 1;
    /** @type {string | undefined} */
    let text;
    if (purpose === 'verify') {
      try {
        const f = JSON.parse(q.user).fields;
        if (typeof f !== 'object' || f === null || Array.isArray(f)) throw new Error('shape');
        text = JSON.stringify({
          verdicts: Object.fromEntries(Object.keys(f).map((k) => [k, 'supported'])),
        });
      } catch {
        st.unmatched++;
        return send(400, {});
      }
    } else {
      const hit = script.find(
        (e) =>
          e.match.purpose === purpose &&
          (e.match.user_contains === undefined || q.user.includes(e.match.user_contains)),
      );
      text = hit?.steps[0]?.ok?.text;
    }
    if (text === undefined) {
      st.unmatched++;
      return send(500, {});
    }
    send(200, {
      id: 'chatcmpl-walk',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text, refusal: null },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
    });
  });
});

server.listen(0, LOOP, () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  save();
  writeFileSync(join(dir, 'port.tmp'), `${port}\n`);
  renameSync(join(dir, 'port.tmp'), join(dir, 'port'));
});
