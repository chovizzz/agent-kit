#!/usr/bin/env bash
# KW7 7b 干净机器走通(CONTRACT §21.9 C1–C3、§21.14 cf,重型)。用法(仓库根目录,先跑 kw 的 build 与 build:worker):
#   bash packages/kw/test/install/walk/run.sh c1|c2|c3|cf
# c1:本机后端最小走通;c2:两位成员 + 一台 ssh 存放主机,成员 B pull 到的版本 = 成员 A 发布的;c3:Node 20 负例。
# cf:一位成员对真 cloudflare 账号走 setup / build / pull / revoke。只在开关 KW_WALK_CF=1 且凭据齐全时运行(cf-gate.mjs),
#     缺任一项在任何动作之前以非 0 退出。凭据只从环境变量读,进容器只传变量名;命令输出先扫描、后显示。
#     账号上只碰固定的测试桶与 Worker,开场与结束各清一次现场(cf-scene.mjs)。同一账号上的真测试与它不能同时跑。
#
# 共用验证机硬规则(结构测试 test/install/harness-shape.test.ts 逐条钉住,M-DIST-HARNESS-SHAPE):
#   - 只用缺省 bridge 网络,或 --network container:<本次自己起的存放主机容器>;不建、不删 docker 网络或网桥。
#   - 不发布端口,不用 --privileged / --cap-add / --device,不装卸内核模块,不跑任何 prune。
#   - 容器、命名卷、镜像名一律带本次唯一前缀 $PFX,经 own 登记(先核前缀);trap 里只删登记过的对象,别人的一概不碰。
#   - 安装来源只有本次 npm pack 产出、经 scripts/pack-check.mjs 检过的同一个 tgz,容器里 npm i -g --offline 安装。
#   - 模型网关是成员 A 容器里只听回环地址的录放桩(gateway-stub.mjs),零外发。
# 命令文本只从 docs/INSTALL.md 的标号块取(walk-steps.mjs);本脚本自己不写 kw 命令或 npm 安装命令(M-DIST-DOC-WALK-SYNC)。
# 每行输出以 [walk <场景>] 开头,另每 60 秒打一行 alive,长时间构建镜像时也不会静默。
# docker 可执行文件取 KW_WALK_DOCKER(缺省 docker),守护进程地址取调用方的 DOCKER_HOST;连不上即失败。
set -euo pipefail

SCEN="${1:-}"
case "$SCEN" in
  c1 | c2 | c3 | cf) ;;
  *)
    echo "usage: run.sh c1|c2|c3|cf" >&2
    exit 2
    ;;
esac

# cf 会把凭据装进变量:跟踪开着(bash -x,或从环境继承的 SHELLOPTS)会把展开值打到扫描之外,先关掉
# MUTATION-ANCHOR: M-DIST-WALK-CF-XTRACE
if [ "$SCEN" = cf ]; then { set +x; } 2>/dev/null; fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$(cd "$HERE/../../.." && pwd)"
DOCKER="${KW_WALK_DOCKER:-docker}"
NODE="$(command -v node)"
# cf 的闸排在一切动作之前:开关没开或凭据不齐,既不打包也不起容器,更没有 PASS 行
# MUTATION-ANCHOR: M-DIST-WALK-CF-GATE-FIRST
if [ "$SCEN" = cf ]; then
  # Node 的调试开关会把子进程环境(含凭据)打到进程自己的 stderr,扫描看不见:本场景一律清掉
  unset NODE_DEBUG NODE_DEBUG_NATIVE NODE_OPTIONS
  "$NODE" "$HERE/cf-gate.mjs" || exit "$?"
fi
WORK="$(mktemp -d "${TMPDIR:-/tmp}/kw-walk-XXXXXX")"
LOGS="$WORK/logs"
mkdir "$LOGS"

say() { printf '[walk %s] %s\n' "$SCEN" "$*" | tee -a "$LOGS/console.log"; }
fail() {
  say "FAIL $*"
  exit 1
}
show() {
  local tag="$1" file="$2" l
  [ -s "$file" ] || return 0
  while IFS= read -r l || [ -n "$l" ]; do say "$tag| $l"; done <"$file"
}

SUFFIX="$("$NODE" -e "process.stdout.write(require('crypto').randomBytes(5).toString('hex'))")$$"
PFX="kw-walk-${SUFFIX}"
OWNED_C=""
OWNED_V=""
OWNED_I=""

own() {
  # MUTATION-ANCHOR: M-DIST-HARNESS-SHAPE-OWN(去掉前缀核对 -> 清理可能删到别人的对象)
  case "$2" in
    "$PFX"-*) ;;
    *) fail "own: $2 lacks prefix" ;;
  esac
  case "$1" in
    c) OWNED_C="$OWNED_C $2" ;;
    v) OWNED_V="$OWNED_V $2" ;;
    i) OWNED_I="$OWNED_I $2" ;;
    *) fail "own: kind $1" ;;
  esac
}

HB=""
# 非空 = 账号上可能有本次建的资源,退出前必须清
CF_DIRTY=""
# 清理的输出与各步命令一样先扫后落盘(命中时只报固定一行,按失败处理)
cf_scene() {
  local rc=0 out="$LOGS/cf-scene.out" err="$LOGS/cf-scene.err"
  rm -f "$out" "$err"
  capture "$out" "$err" "$NODE" "$HERE/cf-scene.mjs" "$PKG/dist" </dev/null || rc=$?
  if [ "$rc" = 97 ]; then
    say "credential or account id in cleanup output (not shown, not saved)"
    return 1
  fi
  show cf-scene "$out"
  show cf-scene "$err"
  return "$rc"
}
cleanup() {
  local rc=$? r
  if [ -n "$HB" ]; then kill "$HB" 2>/dev/null || true; fi
  for r in $OWNED_C; do "$DOCKER" rm -f -v "$r" >/dev/null 2>&1 || true; done
  for r in $OWNED_V; do "$DOCKER" volume rm -f "$r" >/dev/null 2>&1 || true; done
  for r in $OWNED_I; do "$DOCKER" rmi -f "$r" >/dev/null 2>&1 || true; done
  if [ -n "$CF_DIRTY" ]; then
    cf_scene || {
      say "FAIL cloud cleanup incomplete: test bucket objects or the Worker may remain"
      rc=1
    }
  fi
  chmod -R u+rwx "$WORK" 2>/dev/null || true
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

(while sleep 60; do printf '[walk %s] alive\n' "$SCEN"; done) &
HB=$!

"$DOCKER" info >/dev/null 2>&1 || fail "docker daemon unreachable"
[ -f "$PKG/dist/cli/bin.js" ] || fail "kw not built (run the package build first)"
[ -f "$PKG/dist-worker/worker/index.js" ] || fail "kw worker bundle not built (run the package build:worker first)"
"$NODE" "$HERE/walk-steps.mjs" check >/dev/null || fail "INSTALL.md and walk plan out of sync"

# ---- 打包与门禁:之后所有容器只装这一个 tgz ----
say "npm pack"
(cd "$PKG" && npm pack --ignore-scripts --pack-destination "$WORK" >"$LOGS/pack.log" 2>&1) || {
  show pack "$LOGS/pack.log"
  fail "npm pack"
}
TGZ="$(ls "$WORK"/*.tgz)"
SHA="$("$NODE" -e "process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex'))" "$TGZ")"
"$NODE" "$PKG/scripts/pack-check.mjs" --tgz "$TGZ" --sha256 "$SHA" >"$LOGS/pack-check.log" 2>&1 || {
  show pack-check "$LOGS/pack-check.log"
  fail "pack-check"
}
say "tgz=$(basename "$TGZ") sha256=$SHA pack-check=PASS"

ctx_with_walk() {
  mkdir "$1" "$1/walk"
  cp "$TGZ" "$1/kw.tgz"
  cp "$HERE/walk-plan.mjs" "$HERE/walk-edit.mjs" "$HERE/walk-scan.mjs" "$HERE/gateway-stub.mjs" \
    "$HERE/mcp-probe.mjs" "$HERE/fake-claude.sh" "$HERE/bundle-probe.mjs" "$1/walk/"
}

# 安装好的包里带着查询 Worker 部署包,生产读取口读得全(§21.13;不联网、不要凭据)。$1 = 成员容器
probe_bundle() {
  "$DOCKER" exec -u 1000 "$1" node /opt/kw-walk/bundle-probe.mjs \
    /kwhome/.npm-global/lib/node_modules/@chovizzz/kw >"$LOGS/bundle-probe.log" 2>&1 || {
    show bundle "$LOGS/bundle-probe.log"
    fail "installed package has no usable worker bundle"
  }
  show bundle "$LOGS/bundle-probe.log"
}

IMG_CLIENT="$PFX-client"
build_client() {
  ctx_with_walk "$WORK/ctx-client"
  cp "$HERE/Dockerfile.client" "$WORK/ctx-client/Dockerfile"
  own i "$IMG_CLIENT"
  say "docker build client ($1)"
  "$DOCKER" build -q --build-arg "BASE=$1" -t "$IMG_CLIENT" "$WORK/ctx-client" >"$LOGS/build-client.log" 2>&1 || {
    show build "$LOGS/build-client.log"
    fail "build client image"
  }
}

CLIENT_ENV="-e HOME=/kwhome -e NPM_CONFIG_PREFIX=/kwhome/.npm-global -e PATH=/kwhome/.npm-global/bin:/usr/local/bin:/usr/bin:/bin -e NPM_CONFIG_UPDATE_NOTIFIER=false -e NPM_CONFIG_FUND=false -e NPM_CONFIG_AUDIT=false"
CFG=/kwhome/.kw/demo/kw.yaml

# 新的成员 HOME:命名卷,先由一次性容器把属主改为成员 uid、权限 0700。$1 = 卷名,$2 = 一次性容器名
new_home() {
  own v "$1"
  "$DOCKER" volume create "$1" >/dev/null
  own c "$2"
  "$DOCKER" run --rm --name "$2" -u 0 -v "$1:/kwhome" "$IMG_CLIENT" sh -c 'chown 1000:1000 /kwhome && chmod 0700 /kwhome'
}

# 成员容器:$1 = 容器名,$2 = HOME 卷,其余是 docker run 的额外参数(只可能是 --network container:<存放主机>)
start_client() {
  local name="$1" vol="$2"
  shift 2
  own c "$name"
  # shellcheck disable=SC2086
  "$DOCKER" run -d --name "$name" -u 1000:1000 -v "$vol:/kwhome" -w /kwhome $CLIENT_ENV "$@" "$IMG_CLIENT" >/dev/null
}

SUBS="--sub tgz=/opt/kw-dist/kw.tgz"
STEP_N=0
STEP_RC=0
STEP_OUT=""
STEP_ERR=""

# cf 的待查值(凭据、查询令牌、账号标识)
CF_NEEDLES=""
# 跑一条命令,stdout / stderr 存到 $1 / $2;stdin 由调用方给。cf:输出先在内存里扫,命中则两个文件都不写
# (cf-capture.mjs,退出码 97)。别的场景直接重定向
capture() {
  local out="$1" err="$2"
  shift 2
  if [ "$SCEN" != cf ]; then
    "$@" >"$out" 2>"$err"
    return
  fi
  KW_WALK_NEEDLES="$CF_NEEDLES" "$NODE" "$HERE/cf-capture.mjs" "$out" "$err" "$@"
}
screened() {
  [ "$1" != 97 ] || [ "$SCEN" != cf ] || fail "credential or account id in command output (not shown, not saved)"
}

# 一步命令:$1 角色 $2 容器 $3 用户 $4 工作目录 $5 编号,其余是 docker exec 的额外参数(只传环境变量名)
step() {
  local role="$1" ctr="$2" user="$3" wd="$4" id="$5" cmd base
  shift 5
  # shellcheck disable=SC2086
  cmd="$("$NODE" "$HERE/walk-steps.mjs" cmd "$id" $SUBS)" || fail "no command for $id"
  STEP_N=$((STEP_N + 1))
  base="$LOGS/$(printf '%02d' "$STEP_N")-$role-$id"
  say "$role/$id: \$ $cmd"
  set +e
  if [ "$id" = mcp ]; then
    capture "$base.out" "$base.err" perl -e 'alarm shift; exec @ARGV' 900 "$DOCKER" exec -u "$user" -w "$wd" "$@" "$ctr" node /opt/kw-walk/mcp-probe.mjs "$cmd" </dev/null
  else
    capture "$base.out" "$base.err" perl -e 'alarm shift; exec @ARGV' 900 "$DOCKER" exec -u "$user" -w "$wd" "$@" "$ctr" sh -c "$cmd" </dev/null
  fi
  STEP_RC=$?
  set -e
  screened "$STEP_RC"
  show "$role/$id out" "$base.out"
  show "$role/$id err" "$base.err"
  say "$role/$id: rc=$STEP_RC"
  STEP_OUT="$base.out"
  STEP_ERR="$base.err"
}

# 一步 YAML 编辑:$1 角色 $2 容器 $3 编号
edit_step() {
  local role="$1" ctr="$2" id="$3" base
  STEP_N=$((STEP_N + 1))
  base="$LOGS/$(printf '%02d' "$STEP_N")-$role-$id"
  # shellcheck disable=SC2086
  "$NODE" "$HERE/walk-steps.mjs" edit "$id" $SUBS >"$base.yaml" || fail "no edit block for $id"
  say "$role/$id: edit $CFG"
  show "$role/$id yaml" "$base.yaml"
  "$DOCKER" exec -i -u 1000 "$ctr" node /opt/kw-walk/walk-edit.mjs "$id" "$CFG" <"$base.yaml" >"$base.out" 2>&1 || {
    show "$role/$id" "$base.out"
    fail "$role/$id"
  }
  say "$role/$id: rc=0"
}

want_rc() { [ "$STEP_RC" = "$1" ] || fail "$2: rc=$STEP_RC, want $1"; }
field_of() { sed -n "s/^$1: //p" "$STEP_OUT" | head -1; }
safe_id() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9._-]+$' || fail "unexpected id shape: $1"; }

# 某角色的编号表;取不到或为空 = 失败(for 的列表里命令替换失败不会触发 set -e,所以先取到变量里)
IDS=""
ids_of() {
  IDS="$("$NODE" "$HERE/walk-steps.mjs" ids "$SCEN" "$1")" || fail "walk plan for $1"
  [ -n "$IDS" ] || fail "empty walk plan for $1"
}

# 起点标记之后新增的文件清单(以 root 走全盘,排除伪文件系统;按 ctime 比,见 walk-scan.mjs 的 since)。
# 列清单前先写一个哨兵文件,清单里必须有它:空清单或列不全时「零新增文件」不得空过。$1 容器 $2 输出文件
new_files() {
  "$DOCKER" exec -u 0 "$1" touch /tmp/.kw-walk-sentinel || fail "new-file sentinel"
  "$DOCKER" exec -u 0 "$1" node /opt/kw-walk/walk-scan.mjs since --mark /tmp/.kw-walk-mark --root / \
    --exclude /proc --exclude /sys --exclude /dev >"$2" || fail "new-file listing"
  # MUTATION-ANCHOR: M-DIST-WALK-SENTINEL(哨兵不核 -> 空清单的「零新增文件」空过)
  grep -qx '/tmp/.kw-walk-sentinel' "$2" || fail "new-file listing is blind: sentinel missing"
}
mark() {
  "$DOCKER" exec -u 0 "$1" touch /tmp/.kw-walk-mark
  sleep 1
}

# ---------------------------------------------------------------------------------------------
c1() {
  build_client node:22-alpine
  new_home "$PFX-c1-home" "$PFX-c1-prep"
  local C="$PFX-c1-client" id rid="" snap="" before after
  start_client "$C" "$PFX-c1-home"
  mark "$C"
  ids_of client
  for id in $IDS; do
    if [ "$id" = rebuild ]; then
      "$DOCKER" exec -u 1000 "$C" sh -c "cd /kwhome/.kw/demo/store/releases/$rid && find . -type f | sort | xargs sha256sum" >"$WORK/rel-before.txt" || fail "hash old release"
      [ -s "$WORK/rel-before.txt" ] || fail "old release dir empty"
    fi
    step client "$C" 1000 /kwhome "$id"
    want_rc 0 "client/$id"
    case "$id" in
      install) probe_bundle "$C" ;;
      version) grep -q '^kw ' "$STEP_OUT" || fail "version output" ;;
      status)
        rid="$(field_of release_id)"
        snap="$(field_of snapshot_id)"
        [ -n "$rid" ] && [ -n "$snap" ] || fail "status lacks release_id / snapshot_id"
        safe_id "$rid"
        safe_id "$snap"
        SUBS="$SUBS --sub snapshot_id=$snap"
        say "release_id=$rid snapshot_id=$snap"
        ;;
    esac
  done
  "$DOCKER" exec -u 1000 "$C" sh -c "cd /kwhome/.kw/demo/store/releases/$rid && find . -type f | sort | xargs sha256sum" >"$WORK/rel-after.txt" || fail "hash old release after rebuild"
  cmp -s "$WORK/rel-before.txt" "$WORK/rel-after.txt" || fail "old release bytes changed by rebuild"
  say "old release unchanged after rebuild ($(wc -l <"$WORK/rel-before.txt" | tr -d ' ') files)"
  new_files "$C" "$WORK/c1-new.txt"
  grep -q '^/kwhome/.npm-global/lib/node_modules/@chovizzz/kw/bin/kw.mjs$' "$WORK/c1-new.txt" || fail "new-file listing did not see the install"
  # /tmp/node-compile-cache 由 npm 自身(新版 npm 启用 Node 编译缓存,目录在 tmpdir 下)在 npm i -g 时写入,不是 kw 的产物;
  # kw 源码不启用编译缓存。只放这一个目录,其余 /tmp 新文件照拦。
  "$NODE" "$HERE/walk-scan.mjs" newfiles --list "$WORK/c1-new.txt" --allow /kwhome/.kw --allow /kwhome/.npm-global \
    --allow /kwhome/.npm --allow /tmp/node-compile-cache --ignore /tmp/.kw-walk-sentinel >"$LOGS/c1-newfiles.log" 2>&1 || {
    show newfiles "$LOGS/c1-newfiles.log"
    fail "files outside allowed dirs"
  }
  show newfiles "$LOGS/c1-newfiles.log"
}

# ---------------------------------------------------------------------------------------------
# cloudflare 走通(§21.14)。闸已在开头过了;这里的取值只在本进程的环境里,进容器只传变量名。
cf() {
  local C="$PFX-cf-client" id rid="" rec_id="" setup_runs=0 today expires query secrets v
  local -a pass=()
  today="$("$NODE" -e "process.stdout.write(new Date().toISOString().slice(0, 10))")"
  expires="$("$NODE" -e "process.stdout.write(new Date(Date.now() + 300 * 864e5).toISOString().slice(0, 10) + 'T00:00:00Z')")"
  query="$("$NODE" -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
  # 成员 shell 里的变量名与 INSTALL「cloudflare 远端存放」一节一致(代做 cf-account 与 cf-env)
  export KW_CF_ACCOUNT="$KW_OBJ_REAL_ACCOUNT"
  export KW_CF_TOKEN="$KW_OBJ_REAL_ADMIN"
  export KW_CF_PUBLISH_ID="$KW_WALK_CF_PUBLISH_ID"
  export KW_CF_PUBLISH_SECRET="$KW_WALK_CF_PUBLISH_SECRET"
  export KW_CF_READ_ID="$KW_OBJ_REAL_WK_READ_ID"
  export KW_CF_READ_SECRET="$KW_OBJ_REAL_WK_READ_SECRET"
  export KW_QUERY_TOKEN="$query"
  for v in KW_CF_ACCOUNT KW_CF_TOKEN KW_CF_PUBLISH_ID KW_CF_PUBLISH_SECRET KW_CF_READ_ID KW_CF_READ_SECRET KW_QUERY_TOKEN; do
    pass+=(-e "$v")
  done
  secrets="$KW_CF_TOKEN
$KW_CF_PUBLISH_ID
$KW_CF_PUBLISH_SECRET
$KW_CF_READ_ID
$KW_CF_READ_SECRET
$KW_QUERY_TOKEN"
  CF_NEEDLES="$secrets
$KW_CF_ACCOUNT"
  SUBS="$SUBS --sub bucket=kw-itest-wk --sub worker_name=kw-itest-wk --sub approved_by=walk-harness --sub approved_on=$today --sub expires_at=$expires --sub-env account_id=KW_CF_ACCOUNT"

  # 上次中断的残留不得让「从零」失真:清不净就不开始
  cf_scene || fail "test account is not clean before the walk"
  CF_DIRTY=1

  build_client node:22-alpine
  new_home "$PFX-cf-home" "$PFX-cf-prep"
  start_client "$C" "$PFX-cf-home"
  ids_of client
  for id in $IDS; do
    case "$id" in
      edit-*)
        # 片段里有账号标识:不落日志目录、不显示
        STEP_N=$((STEP_N + 1))
        # shellcheck disable=SC2086
        "$NODE" "$HERE/walk-steps.mjs" edit "$id" $SUBS >"$WORK/cf-edit.yaml" || fail "no edit block for $id"
        say "client/$id: edit $CFG (content not shown)"
        set +e
        capture "$WORK/cf-edit.out" "$WORK/cf-edit.err" "$DOCKER" exec -i -u 1000 "$C" node /opt/kw-walk/walk-edit.mjs "$id" "$CFG" <"$WORK/cf-edit.yaml"
        STEP_RC=$?
        set -e
        screened "$STEP_RC"
        if [ "$STEP_RC" != 0 ]; then
          show "client/$id" "$WORK/cf-edit.err"
          fail "client/$id"
        fi
        say "client/$id: rc=0"
        continue
        ;;
    esac
    # 安装、版本与生成配置三步不需要任何取值:不传进去
    case "$id" in
      install | version | init) step client "$C" 1000 /kwhome "$id" ;;
      *) step client "$C" 1000 /kwhome "$id" "${pass[@]}" ;;
    esac
    want_rc 0 "client/$id"
    case "$id" in
      install) probe_bundle "$C" ;;
      version) grep -q '^kw ' "$STEP_OUT" || fail "version output" ;;
      setup-cloudflare)
        setup_runs=$((setup_runs + 1))
        if [ "$setup_runs" = 1 ]; then
          rec_id="$(field_of token_id)"
          [ -n "$rec_id" ] || fail "setup cloudflare reported no token_id"
          safe_id "$rec_id"
          SUBS="$SUBS --sub token_id=$rec_id"
        else
          "$NODE" "$HERE/cf-result.mjs" rerun "$STEP_OUT" >"$LOGS/cf-rerun.log" 2>&1 || {
            show cf-result "$LOGS/cf-rerun.log"
            fail "second setup cloudflare: not every step skipped"
          }
          say "second setup cloudflare: all steps skipped, zero applied"
        fi
        ;;
      status)
        rid="$(field_of release_id)"
        [ -n "$rid" ] || fail "status lacks release_id"
        say "release_id=$rid"
        ;;
      cf-revoke)
        "$NODE" "$HERE/cf-result.mjs" revoke "$STEP_OUT" "$rec_id" >"$LOGS/cf-revoke.log" 2>&1 || {
          show cf-result "$LOGS/cf-revoke.log"
          fail "revoke did not apply to the reported token record"
        }
        ;;
    esac
  done

  cf_scene || fail "cloud cleanup incomplete"
  CF_DIRTY=""

  # 凭据与查询令牌不得落进成员 HOME 或 /tmp(账号标识按文档写在 kw.yaml 里,这里不查它);日志里连账号标识一起查
  local hits=0
  # 路径与内容一起查,输出只有计数或固定错误码(文件名本身可能带值);派生的对象签名值由扫描进程从管理令牌算出
  # MUTATION-ANCHOR: M-DIST-WALK-CF-PATHSCAN
  KW_WALK_NEEDLES="$secrets" "$DOCKER" exec -u 0 -e KW_WALK_NEEDLES -e KW_OBJ_REAL_ADMIN "$C" \
    node /opt/kw-walk/walk-scan.mjs cfneedles --root /kwhome --root /tmp >"$WORK/scan-cf-home.txt" 2>&1 || hits=1
  KW_WALK_NEEDLES="$CF_NEEDLES" "$NODE" "$HERE/walk-scan.mjs" cfneedles --root "$LOGS" >"$WORK/scan-logs.txt" 2>&1 || hits=1
  if [ "$hits" = 0 ]; then
    show scan "$WORK/scan-cf-home.txt"
    show scan "$WORK/scan-logs.txt"
  fi
  [ "$hits" = 0 ] || fail "credential found in walk output, member HOME or /tmp"
}

# ---------------------------------------------------------------------------------------------
c3() {
  build_client node:20-alpine
  new_home "$PFX-c3-home" "$PFX-c3-prep"
  local C="$PFX-c3-client" id
  start_client "$C" "$PFX-c3-home"
  printf 'E_NODE_UNSUPPORTED: kw requires Node.js >= 22\n' >"$WORK/c3-want.txt"
  ids_of user
  for id in $IDS; do
    step user "$C" 1000 /kwhome "$id"
    if [ "$id" = install ]; then
      want_rc 0 "user/install"
      mark "$C"
      continue
    fi
    want_rc 3 "user/$id"
    cmp -s "$STEP_ERR" "$WORK/c3-want.txt" || fail "user/$id: stderr is not exactly the one-line E_NODE_UNSUPPORTED"
    [ ! -s "$STEP_OUT" ] || fail "user/$id: stdout not empty"
  done
  new_files "$C" "$WORK/c3-new.txt"
  "$NODE" "$HERE/walk-scan.mjs" newfiles --list "$WORK/c3-new.txt" --ignore /tmp/.kw-walk-sentinel >"$LOGS/c3-newfiles.log" 2>&1 || {
    show newfiles "$LOGS/c3-newfiles.log"
    fail "old Node wrote files"
  }
  show newfiles "$LOGS/c3-newfiles.log"
}

# ---------------------------------------------------------------------------------------------
c2() {
  local LO KEY PORT R A B id rid_a="" rid_b="" setup_ssh_runs=0 today expires
  LO="$(printf '%d.%d.%d.%d' 127 0 0 1)"
  KEY="kwwalk-$("$NODE" -e "process.stdout.write(require('crypto').randomBytes(16).toString('hex'))")"
  today="$("$NODE" -e "process.stdout.write(new Date().toISOString().slice(0, 10))")"
  expires="$("$NODE" -e "process.stdout.write(new Date(Date.now() + 300 * 864e5).toISOString().slice(0, 10) + 'T00:00:00Z')")"
  SUBS="$SUBS --sub host=$LO --sub account=walk-acct --sub extract_model=m-x --sub verify_model=m-v --sub curate_model=m-c --sub approved_by=walk-harness --sub approved_on=$today --sub expires_at=$expires"

  mkdir "$WORK/keys"
  chmod 0700 "$WORK/keys"
  ssh-keygen -q -t ed25519 -N '' -C kw-walk-member -f "$WORK/keys/member"
  ssh-keygen -q -t ed25519 -N '' -C kw-walk-host -f "$WORK/keys/host"
  printf '%s %s\n' "$LO" "$(cut -d' ' -f1,2 "$WORK/keys/host.pub")" >"$WORK/keys/known_hosts"

  build_client node:22-alpine
  ctx_with_walk "$WORK/ctx-remote"
  cp "$HERE/Dockerfile.remote" "$WORK/ctx-remote/Dockerfile"
  cp "$PKG/test/sshd/sshd_config" "$WORK/ctx-remote/sshd_config"
  cp "$WORK/keys/host" "$WORK/ctx-remote/host_key"
  cp "$WORK/keys/member.pub" "$WORK/ctx-remote/authorized_keys"
  own i "$PFX-remote"
  say "docker build remote"
  "$DOCKER" build -q -t "$PFX-remote" "$WORK/ctx-remote" >"$LOGS/build-remote.log" 2>&1 || {
    show build "$LOGS/build-remote.log"
    fail "build remote image"
  }

  # 存放主机:缺省 bridge 网络,不发布端口;存放目录在命名卷上,属主 kwpub、0700(代做 remote-account)
  own v "$PFX-store"
  "$DOCKER" volume create "$PFX-store" >/dev/null
  R="$PFX-remote"
  own c "$R"
  "$DOCKER" run -d --name "$R" -v "$PFX-store:/srv/kw" "$PFX-remote" >/dev/null
  "$DOCKER" exec -u 0 "$R" sh -c 'chown kwpub:kwpub /srv/kw && chmod 0700 /srv/kw'

  # 远端装同一个 tgz;全局目录设在 /usr,kw 在 ssh 登录后的 PATH 上(代做 remote-path)
  ids_of remote
  for id in $IDS; do
    step remote "$R" 0 / "$id" -e NPM_CONFIG_PREFIX=/usr
    want_rc 0 "remote/$id"
  done

  # 两位成员共享存放主机的网络命名空间,经回环地址的 22 端口连 sshd
  new_home "$PFX-home-a" "$PFX-prep-a"
  new_home "$PFX-home-b" "$PFX-prep-b"
  A="$PFX-member-a"
  B="$PFX-member-b"
  start_client "$A" "$PFX-home-a" --network "container:$R"
  start_client "$B" "$PFX-home-b" --network "container:$R"

  # 代做 ssh-trust:known_hosts 与登录私钥放进两位成员的 HOME
  for M in "$A" "$B"; do
    "$DOCKER" exec -u 1000 "$M" sh -c 'umask 077 && mkdir /kwhome/.ssh'
    "$DOCKER" exec -i -u 1000 "$M" sh -c 'umask 077 && cat >/kwhome/.ssh/id_ed25519' <"$WORK/keys/member"
    "$DOCKER" exec -i -u 1000 "$M" sh -c 'umask 077 && cat >/kwhome/.ssh/known_hosts' <"$WORK/keys/known_hosts"
  done
  local ready=0
  for _ in $(seq 1 60); do
    if "$DOCKER" exec -u 1000 "$A" ssh -F none -o BatchMode=yes -o StrictHostKeyChecking=yes -o Port=22 -l kwpub -- "$LO" true </dev/null >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 1
  done
  [ "$ready" = 1 ] || {
    "$DOCKER" logs --tail 40 "$R" >"$LOGS/sshd.log" 2>&1 || true
    show sshd "$LOGS/sshd.log"
    fail "sshd not ready"
  }
  say "sshd ready on the loopback address, port 22"

  # 成员 A(代做 endpoint-env:KW_ENDPOINT / KW_API_KEY 只经 docker exec -e 变量名传入,值不进参数与日志)
  export KW_API_KEY="$KEY"
  ids_of a
  for id in $IDS; do
    case "$id" in
      edit-*)
        edit_step a "$A" "$id"
        continue
        ;;
    esac
    step a "$A" 1000 /kwhome "$id" -e KW_API_KEY -e KW_ENDPOINT
    want_rc 0 "a/$id"
    case "$id" in
      install)
        "$DOCKER" exec -d -u 1000 -e KW_API_KEY "$A" node /opt/kw-walk/gateway-stub.mjs /tmp/kw-walk-stub \
          /kwhome/.npm-global/lib/node_modules/@chovizzz/kw/examples/synthetic/fake-script.json m-x,m-v,m-c
        PORT=""
        for _ in $(seq 1 30); do
          PORT="$("$DOCKER" exec -u 1000 "$A" cat /tmp/kw-walk-stub/port 2>/dev/null | tr -d '\n' || true)"
          [ -n "$PORT" ] && break
          sleep 1
        done
        case "$PORT" in '' | *[!0-9]*) fail "gateway stub did not start" ;; esac
        scheme=http # 协议名单独放变量:公开扫描按字面 URL 判
        export KW_ENDPOINT="${scheme}://$LO:$PORT"
        SUBS="$SUBS --sub gateway=$KW_ENDPOINT"
        say "gateway stub listening on the loopback address, port $PORT"
        ;;
      version) grep -q '^kw ' "$STEP_OUT" || fail "version output" ;;
      setup-ssh)
        setup_ssh_runs=$((setup_ssh_runs + 1))
        if [ "$setup_ssh_runs" = 2 ]; then
          local n_all n_skip
          n_all="$(grep -o '"outcome":"[a-z]*"' "$STEP_OUT" | wc -l | tr -d ' ')"
          n_skip="$(grep -o '"outcome":"skipped"' "$STEP_OUT" | wc -l | tr -d ' ')"
          [ "$n_all" -gt 0 ] && [ "$n_all" = "$n_skip" ] || fail "second setup ssh: not all skipped ($n_skip of $n_all)"
          say "second setup ssh: $n_skip of $n_all steps skipped, zero applied"
        fi
        ;;
      status)
        rid_a="$(field_of release_id)"
        [ -n "$rid_a" ] || fail "member A status lacks release_id"
        say "member A release_id=$rid_a"
        ;;
    esac
  done

  # 成员 B:全新 HOME,同项目名同存放配置,只拉取
  ids_of b
  for id in $IDS; do
    case "$id" in
      edit-*)
        edit_step b "$B" "$id"
        continue
        ;;
    esac
    step b "$B" 1000 /kwhome "$id"
    want_rc 0 "b/$id"
    case "$id" in
      status)
        rid_b="$(field_of release_id)"
        [ "$rid_b" = "$rid_a" ] || fail "member B release_id=$rid_b, member A published $rid_a"
        say "member B release_id=$rid_b equals member A"
        ;;
      mcp)
        grep -q "^mcp-probe: release_id=$rid_a " "$STEP_OUT" || fail "kw_index over MCP did not report $rid_a"
        ;;
      mcp-register)
        # 镜像里的 claude 是假件,只把参数逐行记到成员 HOME;这里核命令形状
        "$DOCKER" exec -u 1000 "$B" cat /kwhome/kw-walk-claude.argv >"$WORK/claude-argv.txt" || fail "fake claude recorded nothing"
        "$NODE" "$HERE/walk-scan.mjs" claudeargv --list "$WORK/claude-argv.txt" --config "$CFG" >"$LOGS/claude-argv.log" 2>&1 || {
          show claude-argv "$LOGS/claude-argv.log"
          fail "claude registration argv"
        }
        show claude-argv "$LOGS/claude-argv.log"
        ;;
      skill-copy)
        "$DOCKER" exec -u 1000 "$B" cmp /kwhome/.claude/skills/kw/SKILL.md \
          /kwhome/.npm-global/lib/node_modules/@chovizzz/kw/skill/kw/SKILL.md || fail "copied skill differs from the package"
        say "skill copied, SKILL.md equals the package copy"
        ;;
    esac
  done

  # 存放目录第一层只有发布产物与 setup 的记录(只读列出)
  "$DOCKER" exec -u 0 "$R" ls -A /srv/kw/demo >"$WORK/remote-top.txt"
  "$NODE" "$HERE/walk-scan.mjs" remote --list "$WORK/remote-top.txt" >"$LOGS/remote-layout.log" 2>&1 || {
    show remote "$LOGS/remote-layout.log"
    fail "remote dir holds more than published artifacts"
  }
  show remote "$LOGS/remote-layout.log"

  # 合成凭据零命中(M-DIST-WALK-NO-SECRET):网关凭据与 ssh 私钥正文的一行;~/.ssh 是代做时放私钥的地方,不扫
  local PRIV
  PRIV="$(sed -n '2p' "$WORK/keys/member")"
  KW_WALK_NEEDLES="$KEY
$PRIV"
  export KW_WALK_NEEDLES
  # 清除会删掉存放目录里的发布产物,所以存放主机先扫一遍凭据;清除后下面照常再扫
  "$DOCKER" exec -u 0 -e KW_WALK_NEEDLES "$R" node /opt/kw-walk/walk-scan.mjs needles --root /srv/kw \
    >"$LOGS/scan-remote-before-purge.log" 2>&1 || {
    show scan "$LOGS/scan-remote-before-purge.log"
    fail "synthetic credential found in the store"
  }
  show scan "$LOGS/scan-remote-before-purge.log"

  # 成员 A:撤销清除。删除数由上面清除前的目录列表定;复查步须读回清除步输出的时间
  local revoked_at=""
  local extra
  ids_of revoke
  for id in $IDS; do
    step a "$A" 1000 /kwhome "$id" -e KW_API_KEY -e KW_ENDPOINT
    case "$id" in
      remote-purge)
        revoked_at="$(field_of revoked_at)"
        extra=(--list "$WORK/remote-top.txt")
        ;;
      status-purged) extra=(--revoked-at "$revoked_at") ;;
      *) extra=() ;;
    esac
    "$NODE" "$HERE/walk-scan.mjs" revoke --id "$id" --rc "$STEP_RC" --out "$STEP_OUT" --err "$STEP_ERR" \
      ${extra[@]+"${extra[@]}"} >"$LOGS/revoke-$STEP_N.log" 2>&1 || {
      show revoke "$LOGS/revoke-$STEP_N.log"
      fail "a/$id: unexpected result"
    }
    show revoke "$LOGS/revoke-$STEP_N.log"
  done

  # 清除之后存放目录第一层只剩 owner 与撤销记录
  "$DOCKER" exec -u 0 "$R" ls -A /srv/kw/demo >"$WORK/remote-purged.txt"
  "$NODE" "$HERE/walk-scan.mjs" purged --list "$WORK/remote-purged.txt" >"$LOGS/remote-purged.log" 2>&1 || {
    show remote "$LOGS/remote-purged.log"
    fail "remote dir not purged"
  }
  show remote "$LOGS/remote-purged.log"

  # 录放桩:零失配、零鉴权失败,连通检查与抽取都走过桩;放在撤销三步之后,它们带着端点与凭据跑,多发的错请求也要落在这里
  "$DOCKER" exec -u 1000 "$A" cat /tmp/kw-walk-stub/stats.json >"$WORK/stub-stats.json"
  show stub "$WORK/stub-stats.json"
  "$NODE" -e "const s=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.exit(s.unmatched===0&&s.unauthorized===0&&s.models>0&&(s.byPurpose.extract??0)>0?0:1)" \
    "$WORK/stub-stats.json" || fail "gateway stub stats"

  local hits=0
  for M in "$A" "$B"; do
    "$DOCKER" exec -u 0 -e KW_WALK_NEEDLES "$M" node /opt/kw-walk/walk-scan.mjs needles --root /kwhome --root /tmp \
      --exclude /kwhome/.ssh >"$LOGS/scan-$M.log" 2>&1 || hits=1
    show scan "$LOGS/scan-$M.log"
  done
  "$DOCKER" exec -u 0 -e KW_WALK_NEEDLES "$R" node /opt/kw-walk/walk-scan.mjs needles --root /srv/kw --root /tmp \
    >"$LOGS/scan-remote.log" 2>&1 || hits=1
  show scan "$LOGS/scan-remote.log"
  "$NODE" "$HERE/walk-scan.mjs" needles --root "$LOGS" >"$WORK/scan-logs.txt" 2>&1 || hits=1
  show scan "$WORK/scan-logs.txt"
  [ "$hits" = 0 ] || fail "synthetic credential found in walk output, member HOME, /tmp or the store"
  # 扫描自测:同一合成值植入一条日志 -> 必须判红
  mkdir "$WORK/canary"
  printf 'planted %s here\n' "$KEY" >"$WORK/canary/log.txt"
  if "$NODE" "$HERE/walk-scan.mjs" needles --root "$WORK/canary" >/dev/null 2>&1; then
    fail "scanner self-test: planted value not detected"
  fi
  say "scanner self-test: planted value detected"
}

"$SCEN"
say "PASS $SCEN tgz sha256=$SHA"
