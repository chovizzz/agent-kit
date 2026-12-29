// k=3 启动链用例的 kw 桩:按 `--out` 写一份合成报告,再出外壳的一行结论。行为由环境 STUB_K3 决定。
import { appendFileSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const at = (name) => argv[argv.indexOf(name) + 1];
const { STUB_OUT: dir, STUB_K3: mode, STUB_CRED_ENV: credEnv } = process.env;
const run_id = at('--run-id');
if (mode === 'hang')
  process.on('SIGTERM', () => {
    appendFileSync(join(dir, 'k3-events.log'), `term ${run_id}\n`);
    process.exit(1);
  });
const cred = process.env[credEnv] ?? '';
const leaked = cred !== '' && argv.some((a) => a.includes(cred));
// 处理器装好之后才记 start:测试看到它再发信号
appendFileSync(
  join(dir, 'k3-events.log'),
  `start ${run_id} cred=${String(cred !== '')} in_argv=${String(leaked)} argv0=${argv.slice(0, 2).join('+')}\n`,
);
if (mode === 'hang') setInterval(() => {}, 1000);
else {
  const report = JSON.parse(readFileSync(join(dir, 'report-template.json'), 'utf8'));
  // link:报告写在别处,只在报告路径上放一个符号链接
  const target = mode === 'link' ? join(dir, 'elsewhere.json') : at('--out');
  writeFileSync(target, JSON.stringify({ ...report, run_id }), { flag: 'wx' });
  if (mode === 'link') symlinkSync(target, at('--out'));
  process.stderr.write('RAW-MODEL-OUTPUT\n');
  // 退出时才记 end:下一次的 start 必须排在它之后(三次不重叠)
  process.on('exit', () => appendFileSync(join(dir, 'k3-events.log'), `end ${run_id}\n`));
  process.stdout.write(
    `${JSON.stringify({ outcome: 'passed', run_id, child_exit_code: 0, registry: 'recorded' })}\n`,
  );
}
