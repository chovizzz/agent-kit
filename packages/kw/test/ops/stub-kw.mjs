// 启动脚本测试用的 kw 桩(只在测试里充当 --entry)。
// 只落「形状」:argv、环境变量名、凭据是否等于期望(比摘要)、样本文件的 mode / nlink / 行数 / 摘要、父目录 mode。
// 绝不把凭据或样本原文写盘。环境:STUB_OUT(记录目录)、STUB_MODE(hang | exit | ignore-term)、STUB_EXIT、
// STUB_CRED_ENV(凭据变量名)、STUB_EXPECT_CRED_SHA、STUB_EXPECT_SAMPLES_SHA。
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const env = process.env;
const out = env.STUB_OUT;
const mode = env.STUB_MODE ?? 'hang';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const argv = process.argv.slice(2);
const at = argv.indexOf('--samples');
const samplesPath = at >= 0 ? argv[at + 1] : undefined;

const note = (s) => appendFileSync(join(out, 'events.log'), `${s}\n`);
if (mode !== 'exit') {
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      note(`got ${sig}`);
      if (mode !== 'ignore-term') process.exit(0);
    });
  }
}

const rec = {
  pid: process.pid,
  ppid: process.ppid,
  argv,
  env_names: Object.keys(env).sort(),
  cred_matches: sha(env[env.STUB_CRED_ENV ?? ''] ?? '') === env.STUB_EXPECT_CRED_SHA,
};
if (samplesPath !== undefined) {
  const st = statSync(samplesPath);
  const body = readFileSync(samplesPath);
  rec.samples = {
    mode: st.mode & 0o777,
    nlink: st.nlink,
    lines: body.toString('utf8').split('\n').length - 1,
    sha_matches: sha(body) === env.STUB_EXPECT_SAMPLES_SHA,
    dir_mode: statSync(dirname(samplesPath)).mode & 0o777,
  };
}
writeFileSync(join(out, 'record.json.tmp'), JSON.stringify(rec));
renameSync(join(out, 'record.json.tmp'), join(out, 'record.json'));

if (mode === 'exit') {
  writeSync(1, 'stub-out\n');
  writeSync(2, 'stub-err\n');
  process.exit(Number(env.STUB_EXIT ?? '0'));
}
setInterval(() => {}, 1000);
