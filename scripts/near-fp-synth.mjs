#!/usr/bin/env node
/**
 * near_fp 合成语料生成与阈值选取(离线;D3-nf,契约 W0-50 占位):
 *
 *   node scripts/near-fp-synth.mjs --select [--seed N]        打印阈值选取报告(只含 id / 统计)
 *   node scripts/near-fp-synth.mjs --out <dir> [--seed N]     写 jsonl 语料到 <dir>/in_scope、<dir>/out_of_scope(再喂 near-fp-corpus.mjs;产物不入库)
 *
 * 输入 = 仓内 `rules/org/*.md` 与 `skills/<名>/SKILL.md` 的正文(去 frontmatter,丢弃含 `@` / 路径 / 链接 / 主机名词的单元)+ 手写合成原子。
 * 实现:本脚本只做仓内文件读取与进程拉起(以 `--experimental-strip-types` 加解析钩子子进程加载 TS),逻辑在 `test/tools/near-fp-synth-cli.ts`。
 */
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(here), '..');
const CHILD = 'NEAR_FP_SYNTH_CHILD';

if (process.env[CHILD] !== '1') {
  const register = pathToFileURL(path.join(path.dirname(here), 'lib', 'ts-register.mjs')).href;
  const r = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--disable-warning=ExperimentalWarning',
      '--import',
      register,
      here,
      ...process.argv.slice(2),
    ],
    { stdio: 'inherit', env: { ...process.env, [CHILD]: '1' } },
  );
  process.exit(r.status ?? 1);
}

const tool = await import(
  pathToFileURL(path.join(root, 'test', 'tools', 'near-fp-synth-cli.ts')).href
);
const code = await tool.runSynthCli(process.argv.slice(2), {
  async readRepoFiles() {
    const out = [];
    const rules = (await readdir(path.join(root, 'rules', 'org')))
      .filter((n) => n.endsWith('.md'))
      .sort();
    for (const n of rules) {
      out.push({
        path: `rules/org/${n}`,
        text: await readFile(path.join(root, 'rules', 'org', n), 'utf8'),
      });
    }
    const skills = (await readdir(path.join(root, 'skills'), { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const s of skills) {
      try {
        out.push({
          path: `skills/${s}/SKILL.md`,
          text: await readFile(path.join(root, 'skills', s, 'SKILL.md'), 'utf8'),
        });
      } catch (e) {
        // 没有 SKILL.md 的目录不是技能;其余 I/O 错误不吞(fail-closed)
        if (e?.code !== 'ENOENT') throw e;
      }
    }
    return out;
  },
  async writeFile(p, text) {
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, text, 'utf8');
  },
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
});
process.exit(code);
