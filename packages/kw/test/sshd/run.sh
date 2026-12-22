#!/usr/bin/env bash
# KW6 6a3 ssh-sshd(重型):起一个一次性 sshd 容器(只绑回环、随机端口、固定指纹),跑 test/sshd/ 下的用例,
# 结束时(含失败与中断)删除容器、镜像与临时目录。只动本脚本自己起的东西。
# 用法(仓库根目录):bash packages/kw/test/sshd/run.sh [vitest 参数]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$(cd "$HERE/../.." && pwd)"
cd "$PKG"

DOCKER="$(command -v docker || true)"
for c in "$HOME/.local/bin/docker" /opt/homebrew/bin/docker /usr/local/bin/docker /usr/bin/docker; do
  if [ -z "$DOCKER" ] && [ -x "$c" ]; then DOCKER="$c"; fi
done
if [ -z "$DOCKER" ]; then
  echo "ssh-sshd: docker not found" >&2
  exit 1
fi
if ! "$DOCKER" info >/dev/null 2>&1 && [ -S "$HOME/.colima/default/docker.sock" ]; then
  export DOCKER_HOST="unix://$HOME/.colima/default/docker.sock"
fi
"$DOCKER" info >/dev/null

KEYGEN="$(command -v ssh-keygen || echo /usr/bin/ssh-keygen)"
SSH="$(command -v ssh || echo /usr/bin/ssh)"

# 工作目录放在检出目录内:colima 只把用户目录挂进虚拟机,系统临时目录挂不进容器
WORK="$(mktemp -d "$PKG/.sshd-work-XXXXXX")"
SUFFIX="$(basename "$WORK" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9')"
TAG="kw-sshd-test:$SUFFIX"
NAME="kw-sshd-$SUFFIX-$$"

cleanup() {
  "$DOCKER" rm -f -v "$NAME" >/dev/null 2>&1 || true
  "$DOCKER" rmi -f "$TAG" >/dev/null 2>&1 || true
  chmod -R u+rwx "$WORK" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/ctx/kw" "$WORK/keys" "$WORK/data"
chmod 0700 "$WORK/keys" "$WORK/data"
"$KEYGEN" -q -t ed25519 -N '' -C kw-sshd-client -f "$WORK/keys/client"
"$KEYGEN" -q -t ed25519 -N '' -C kw-sshd-host -f "$WORK/ctx/host_key"
"$KEYGEN" -q -t ed25519 -N '' -C kw-sshd-other -f "$WORK/keys/other_host"
cp "$WORK/keys/client.pub" "$WORK/ctx/authorized_keys"
cp "$HERE/Dockerfile" "$HERE/sshd_config" "$HERE/kw-wrapper.sh" "$WORK/ctx/"

# 远端 kw:本检出的构建产物 + 与 ssh-loopback 相同的入口脚本
pnpm run build >/dev/null
cp -R dist "$WORK/ctx/kw/src"
cp test/remote/child/remote-store-child.mjs "$WORK/ctx/kw/"
printf '{"type":"module"}\n' >"$WORK/ctx/kw/package.json"

"$DOCKER" build -q --build-arg KW_UID="$(id -u)" -t "$TAG" "$WORK/ctx" >/dev/null

# 只绑回环(地址分段拼出),宿主端口随机
LO="$(printf '%d.%d.%d.%d' 127 0 0 1)"
# 同一数据目录挂两处:/srv/kw 与 /srv/kw-alt(目标身份改变的用例经第二处到达同一存放目录)
"$DOCKER" run -d --name "$NAME" -p "$LO::22" -v "$WORK/data:/srv/kw" -v "$WORK/data:/srv/kw-alt" "$TAG" >/dev/null
PORT="$("$DOCKER" port "$NAME" 22/tcp | head -1 | sed 's/.*://')"
case "$PORT" in
  '' | *[!0-9]*)
    echo "ssh-sshd: no port" >&2
    exit 1
    ;;
esac

printf '[localhost]:%s %s\n' "$PORT" "$(cut -d' ' -f1,2 "$WORK/ctx/host_key.pub")" >"$WORK/keys/known_hosts"
printf '[localhost]:%s %s\n' "$PORT" "$(cut -d' ' -f1,2 "$WORK/keys/other_host.pub")" >"$WORK/keys/wrong_known_hosts"

# 等 sshd 就绪(固定指纹、固定身份,不读用户的 ssh 配置)
ready=0
for _ in $(seq 1 60); do
  if "$SSH" -F none -o BatchMode=yes -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$WORK/keys/known_hosts" -o GlobalKnownHostsFile=none \
    -o IdentitiesOnly=yes -o IdentityAgent=none -i "$WORK/keys/client" \
    -p "$PORT" -l kwpub -- localhost true </dev/null >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" != 1 ]; then
  echo "ssh-sshd: sshd not ready" >&2
  "$DOCKER" logs --tail 40 "$NAME" >&2 || true
  exit 1
fi

rc=0
KW_SSHD_PORT="$PORT" \
  KW_SSHD_USER=kwpub \
  KW_SSHD_KEY="$WORK/keys/client" \
  KW_SSHD_KNOWN_HOSTS="$WORK/keys/known_hosts" \
  KW_SSHD_WRONG_KNOWN_HOSTS="$WORK/keys/wrong_known_hosts" \
  KW_SSHD_WORK="$WORK/data" \
  KW_SSHD_REMOTE_BASE=/srv/kw \
  KW_SSHD_REMOTE_ALT_BASE=/srv/kw-alt \
  pnpm exec vitest run --config vitest.sshd.config.ts "$@" || rc=$?
if [ "$rc" != 0 ]; then "$DOCKER" logs --tail 40 "$NAME" >&2 || true; fi
exit "$rc"
