// KW7 7b 干净机器走通(CONTRACT §21.9)的步骤计划:每个场景、每个角色按序执行 INSTALL.md 里哪些标了号的块。
// 命令与 YAML 片段的文本只在 INSTALL.md 里;本文件只列编号与编辑方式(同源闸 M-DIST-DOC-WALK-SYNC 核两边集合相等)。
// 零 IO、零依赖:同一份文件既给 vitest 读,也烘进客户端镜像给 walk-edit.mjs 用。

/**
 * 场景 → 角色 → 有序编号。`edit-` 开头的是 YAML 编辑块,其余是命令块。
 * c1:本机后端;c2:两位成员 + 一台存放主机走 ssh;c3:Node 20 负例(安装预期成功,之后两步预期退出码 3);
 * cf:一位成员走 cloudflare(真账号,开关与凭据齐全才跑,§21.14)。
 */
export const PLAN = Object.freeze({
  c1: Object.freeze({
    client: Object.freeze(['install', 'version', 'init', 'estimate', 'build', 'status', 'rebuild']),
  }),
  c2: Object.freeze({
    remote: Object.freeze(['install']),
    a: Object.freeze([
      'install',
      'version',
      'init',
      'edit-model',
      'edit-budget',
      'edit-approvals-a',
      'edit-storage',
      'setup-gateway',
      'setup-gateway-check',
      'setup-ssh',
      'estimate',
      'build',
      'status',
      'setup-ssh',
    ]),
    b: Object.freeze([
      'install',
      'init',
      'edit-storage',
      'edit-approvals-b',
      'pull',
      'status',
      'mcp',
      'mcp-register',
      'skill-copy',
    ]),
    // 成员 A 容器里收尾:撤销清除(§20.13 第 8 条、§20.19)。清除前读状态、清除、清除后复查
    revoke: Object.freeze(['status-remote', 'remote-purge', 'status-purged']),
  }),
  c3: Object.freeze({
    user: Object.freeze(['install', 'version', 'init']),
  }),
  cf: Object.freeze({
    client: Object.freeze([
      'install',
      'version',
      'init',
      'edit-cf-storage',
      'edit-approvals-cf',
      'setup-cloudflare',
      'setup-cloudflare',
      'setup-cloudflare-check',
      'estimate',
      'build',
      'status',
      'pull',
      'cf-revoke',
    ]),
  }),
});

/**
 * INSTALL「开始之前(手动做)」里由走通脚本代做的条目(`<!-- kw-manual: … -->`)。集合钉死:文档增删一条而这里不跟 = 判红。
 * node22:镜像自带 Node 22(C3 换 Node 20);npm-prefix:成员以非 root 运行,全局目录设到 HOME 下;
 * remote-account:存放主机的专用账号与 0700 的上级目录;remote-path:远端 `kw` 与 `node` 在登录后的 PATH 上;
 * ssh-trust:成员 HOME 里的 known_hosts 与登录私钥;endpoint-env:成员 A 的 shell 里设好端点与凭据两个环境变量;
 * cf-account:账号开通与控制台里建凭证(走通用固定的测试账号与现成凭证);cf-env:把账号标识、令牌与凭证放进环境变量。
 */
export const HARNESS_DONE = Object.freeze([
  'node22',
  'npm-prefix',
  'remote-account',
  'remote-path',
  'ssh-trust',
  'endpoint-env',
  'cf-account',
  'cf-env',
]);

/** INSTALL 里不由走通执行的块(`<!-- kw-nowalk: … -->`):从 registry 安装,首发后由 C4 跑。 */
export const NO_WALK = Object.freeze(['registry-install']);

/**
 * YAML 编辑块的落法。`replace`:`find` 在文件里恰好出现一次,整段换成片段;`append`:片段接在文件末尾。
 * `find` 是正则源码(多行);命中零次或多次 = 拒(不猜)。
 */
export const EDITS = Object.freeze({
  'edit-model': Object.freeze({
    kind: 'replace',
    find: '^  adapter: fake\\n  fake:\\n    script: [^\\n]*\\n    judge_script: [^\\n]*\\n',
  }),
  'edit-budget': Object.freeze({ kind: 'replace', find: '^    call_max_tokens: 65536\\n' }),
  'edit-approvals-a': Object.freeze({ kind: 'replace', find: '^  approvals: \\[\\]\\n' }),
  'edit-approvals-b': Object.freeze({ kind: 'replace', find: '^  approvals: \\[\\]\\n' }),
  'edit-storage': Object.freeze({ kind: 'append' }),
  'edit-cf-storage': Object.freeze({ kind: 'append' }),
  'edit-approvals-cf': Object.freeze({ kind: 'replace', find: '^  approvals: \\[\\]\\n' }),
});

/** INSTALL 里允许出现的占位符;走通时逐个换成本次取值,换完仍有尖括号占位 = 拒。 */
export const PLACEHOLDERS = Object.freeze([
  'tgz',
  'version',
  'snapshot_id',
  'host',
  'gateway',
  'account',
  'extract_model',
  'verify_model',
  'curate_model',
  'approved_by',
  'approved_on',
  'expires_at',
  'bucket',
  'worker_name',
  'account_id',
  'token_id',
]);
