import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { guardRealHome, makeFx, putOutside, runScript } from './helpers.js';
import type { Fx } from './helpers.js';

guardRealHome();

/** 受控的假 CLI:行为由 <root>/stub-mode.txt 决定,便于在副本里制造各种不确定性。 */
const STUB = `
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
const argv = process.argv.slice(2);
const root = argv[argv.indexOf('--root') + 1];
const mode = fs.readFileSync(path.join(root, 'stub-mode.txt'), 'utf8').trim();
if (mode === 'stub') { process.stderr.write('agent-kit build: 未实现\\n'); process.exit(64); }
if (mode === 'fail') process.exit(1);
const out = path.join(root, 'out');
fs.mkdirSync(path.join(out, 'claude'), { recursive: true });
if (mode === 'empty') process.exit(0);
let body = 'rule one\\n';
if (mode === 'tz') body += 'tz=' + process.env.TZ + '\\n';
if (mode === 'lang') body += 'lang=' + process.env.LANG + '\\n';
if (mode === 'cwd') body += 'cwd=' + path.basename(process.cwd()) + '\\n';
if (mode === 'abs') body += 'root=' + root + '\\n';
if (mode === 'ts') body += 'built=' + new Date().toISOString() + '\\n';
if (mode === 'ts-slash') body += 'built: 2024/01/02\\n';
if (mode === 'ts-rfc') body += 'Date: Mon, 01 Jan 2024 10:00:00 GMT\\n';
if (mode === 'ts-epoch-json') fs.writeFileSync(path.join(out, 'claude', 'meta.json'), '{"generated_at": 1700000000}\\n');
if (mode === 'ts-epoch-comment') body = '# built 1700000000\\n' + body;
if (mode === 'benign-numbers') {
  fs.writeFileSync(path.join(out, 'claude', 'meta.json'), '{"max_tokens": 1700000000, "size": 1234567890, "generated_at": 123456, "id": "a1700000000b", "candidate_id": 1700000000}\\n');
  body += 'validate: 1700000000 tokens\\nrange 5000000000\\ntimeout=1700000000\\nbuiltins=1700000000\\nupdate_check: 1700000000\\ntimestamped=1700000000\\n';
}
if (mode === 'user') body += 'by=' + os.userInfo().username + '\\n';
if (mode === 'home') body += 'p=/Users/x/y\\n';
fs.writeFileSync(path.join(out, 'claude', 'CLAUDE.md'), body);
`;

async function setup(mode: string): Promise<{ fx: Fx; cli: string }> {
  const fx = await makeFx('a1-');
  await fx.put('kit.toml', '[kit]\nname = "x"\n');
  await fx.put('src/rule.md', 'hello\n');
  await fx.put('stub-mode.txt', mode + '\n');
  const cli = await putOutside(fx, 'stub-cli.mjs', STUB);
  return { fx, cli };
}

const a1 = (fx: Fx, cli: string) =>
  runScript('a1-determinism.sh', ['--root', fx.root, '--cli', cli], fx.env());

// 脚本只把长于 3 个字符的禁用串打成「禁用串」,恰为 3 个字符的原样打印(如用户名 3 个字符的机器)。
// user 模式的 out/ 里只有用户名这一个禁用串,两种文案都说明它被抓到
const USER_HIT = /含 (禁用串|[^\s(]{3})\(/;

describe('A1 确定性', () => {
  it('确定性的构建 => 退出 0(正向控制),且做了 5 次构建', async () => {
    const { fx, cli } = await setup('ok');
    const r = a1(fx, cli);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('树哈希全等');
    expect(r.stdout).toMatch(/default.*\n.*tz-shanghai/s);
  });
  it.each([
    ['tz', '树哈希不一致'],
    ['lang', '树哈希不一致'],
    ['cwd', '树哈希不一致'],
    ['ts', '时间戳'],
    ['abs', '禁用串'],
    ['user', USER_HIT],
    ['home', '禁用串'],
  ] as [string, string | RegExp][])('故意制造不确定性:%s => 退出 1', async (mode, msg) => {
    const { fx, cli } = await setup(mode);
    const r = a1(fx, cli);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toMatch(msg);
  });
  it.each([
    ['ts-slash', 'YYYY/MM/DD'],
    ['ts-rfc', 'RFC2822'],
    ['ts-epoch-json', 'epoch(键值)'],
    ['ts-epoch-comment', 'epoch(注释头)'],
  ])('恒定的非 ISO 时间戳(哈希全等也要抓到):%s => 退出 1', async (mode, kind) => {
    const { fx, cli } = await setup(mode);
    const r = a1(fx, cli);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain(`疑似时间戳(${kind})`);
  });
  it('正向对照:普通的 10 位数 / 非时间键的大数 / 区间外的数不算时间戳 => 退出 0', async () => {
    const { fx, cli } = await setup('benign-numbers');
    const r = a1(fx, cli);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('树哈希全等');
  });
  it('空 out/ 不能证明确定性 => 退出 1', async () => {
    const { fx, cli } = await setup('empty');
    const r = a1(fx, cli);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain('空的');
  });
  it('build 是命令桩(64)=> 退出 4(未执行,不是通过)', async () => {
    const { fx, cli } = await setup('stub');
    const r = a1(fx, cli);
    expect(r.status, r.stdout).toBe(4);
    expect(r.stdout).toContain('命令桩');
  });
  it('build 失败 => 退出 1', async () => {
    const { fx, cli } = await setup('fail');
    expect(a1(fx, cli).status).toBe(1);
  });
  it('CLI 不存在 => 退出 4', async () => {
    const { fx } = await setup('ok');
    const r = a1(fx, path.join(fx.dir, 'nope.js'));
    expect(r.status).toBe(4);
  });
  it('未知选项 => 退出 2', async () => {
    const { fx, cli } = await setup('ok');
    const r = runScript(
      'a1-determinism.sh',
      ['--root', fx.root, '--cli', cli, '--bogus'],
      fx.env(),
    );
    expect(r.status).toBe(2);
  });
});
