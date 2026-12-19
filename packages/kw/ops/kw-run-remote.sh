#!/bin/sh
# kw-run-remote.sh:真跑批的远端启动脚本(CONTRACT §19.26-wa3,订正 §19.7 第三条)。
#
# 脚本随评审过的提交在远端检出里,由 ssh 以 `sh <路径>` 调用;凭据与敏感词样本只经 ssh 的标准输入进入,
# 不进 argv、不落盘(样本除外:样本写入 0700 临时目录内的 0600 文件,退出或收到信号时删除)。
#
# 调用:
#   sh kw-run-remote.sh --node <abs> --entry <abs> --key-env <NAME> --tmp-parent <abs> -- <leak-scan run 参数,不含 --samples>
#
# 标准输入(恰好这些行,其后必须 EOF):
#   第 1 行  KWLAUNCH1
#   第 2 行  凭据(单行,可打印 ASCII 无空白,8..4096 字节)
#   第 3 行  样本行数 N(1..10000,十进制无前导零)
#   随后 N 行样本(非空,无控制字符,每行不超过 4096 字节)
#
# 行为:校验全部通过才建临时目录并启动 kw;任一校验失败 -> 非零退出(64)、kw 零启动、不留残余。
# 诊断只用固定短码(stderr 一行 `kw-run-remote: <code>`),绝不回显任何输入内容。
# 退出码 = kw 的退出码;收到 HUP / INT / TERM -> 先把 TERM 转给 kw、等它退出、清理,再以 128+n 退出。
# 命名残余:本脚本被 KILL 时无法清理(目录 0700 / 样本 0600 留在 --tmp-parent 下);同用户可经 ps eww 看到 kw 进程环境。

set -eu
umask 077
# MUTATION-ANCHOR: M-WIRE-SH-XTRACE(环境继承的 xtrace 必须在读入任何输入之前拒绝,否则 shell 会把输入行写进 stderr)
case $- in
*x*)
	printf 'kw-run-remote: %s\n' bad_arg >&2
	exit 64
	;;
esac
set +x
LC_ALL=C
unset IFS CDPATH ENV BASH_ENV
# MUTATION-ANCHOR: M-WIRE-SH-HISTFILE(远端 shell 不记历史;kw 子进程环境里也不得带 HISTFILE)
unset HISTFILE
PATH=/usr/bin:/bin
rc=0
sigrc=0
tmp=
child=
cred=
n=

die() {
	printf 'kw-run-remote: %s\n' "$1" >&2
	exit 64
}

# 清理:幂等。样本文件、临时目录、凭据变量。退出码不受影响。
cleanup() {
	if [ -n "$tmp" ]; then
		rm -f "$tmp/samples.txt" || :
		rmdir "$tmp" 2>/dev/null || :
		tmp=
	fi
	cred=
	unset cred || :
}

# 收到信号。处理函数只转发、立刻返回(shell 在处理函数运行期间会推迟同类信号,不能在里面等 kw):
# 第一次转发 TERM(后台任务在非交互 shell 里继承「忽略 INT / QUIT」,所以统一转 TERM)并记下退出码;
# 第二次升级为 KILL(kw 忽略 TERM 时不会永远挂住)。kw 还没启动时直接清理退出。等待与清理在主流程里。
on_signal() {
	if [ -z "$child" ]; then
		cleanup
		exit "$1"
	fi
	if [ "$sigrc" -eq 0 ]; then
		sigrc=$1
		kill -TERM "$child" 2>/dev/null || :
	else
		kill -KILL "$child" 2>/dev/null || :
	fi
}

# 绝对路径,字符集收窄(无空白 / 控制字符 / 引号),无 `.` `..` 空段
is_abs_path() {
	case $1 in
	*[!A-Za-z0-9._/+@:-]*) return 1 ;;
	*/../* | */.. | */./* | */. | *//*) return 1 ;;
	/*) return 0 ;;
	esac
	return 1
}

NODE=
ENTRY=
KEYENV=
TMPP=
sawdd=0
while [ $# -gt 0 ]; do
	case $1 in
	--node)
		[ $# -ge 2 ] && [ -z "$NODE" ] || die bad_arg
		NODE=$2
		shift 2
		;;
	--entry)
		[ $# -ge 2 ] && [ -z "$ENTRY" ] || die bad_arg
		ENTRY=$2
		shift 2
		;;
	--key-env)
		[ $# -ge 2 ] && [ -z "$KEYENV" ] || die bad_arg
		KEYENV=$2
		shift 2
		;;
	--tmp-parent)
		[ $# -ge 2 ] && [ -z "$TMPP" ] || die bad_arg
		TMPP=$2
		shift 2
		;;
	--)
		shift
		sawdd=1
		break
		;;
	*) die bad_arg ;;
	esac
done

[ "$sawdd" = 1 ] || die bad_arg
is_abs_path "$NODE" || die bad_arg
is_abs_path "$ENTRY" || die bad_arg
is_abs_path "$TMPP" || die bad_arg
[ -f "$NODE" ] && [ -x "$NODE" ] || die bad_arg
[ -f "$ENTRY" ] || die bad_arg
[ -d "$TMPP" ] && [ -w "$TMPP" ] || die bad_arg

# 环境变量名:^[A-Z][A-Z0-9_]{1,63}$,且不是保留名 / KW_* / 动态加载与 shell 启动相关前缀
case $KEYENV in
[!A-Z]* | *[!A-Z0-9_]*) die bad_arg ;;
PATH | HOME | TMPDIR | LANG | LC_* | IFS | PWD | OLDPWD | SHELL | ENV | BASH_ENV | NODE_* | KW_* | LD_* | DYLD_*) die bad_arg ;;
esac
[ "${#KEYENV}" -ge 2 ] && [ "${#KEYENV}" -le 64 ] || die bad_arg

# MUTATION-ANCHOR: M-WIRE-SH-SAMPLES-DUP(--samples 由脚本自己加,透传参数里(第一个 `--` 之前)不得出现)
for a in "$@"; do
	case $a in
	--) break ;;
	--samples | --samples=*) die bad_arg ;;
	esac
done

# 读头与凭据与行数(还没有建任何目录)
IFS= read -r hdr || die bad_header
[ "$hdr" = KWLAUNCH1 ] || die bad_header
IFS= read -r cred || die bad_key
# MUTATION-ANCHOR: M-WIRE-SH-EMPTY-KEY(空 / 含空白或控制字符 / 过短过长的凭据必须拒)
case $cred in
'' | *[![:graph:]]*) die bad_key ;;
esac
[ "${#cred}" -ge 8 ] && [ "${#cred}" -le 4096 ] || die bad_key
IFS= read -r n || die bad_count
case $n in
'' | 0* | *[!0-9]*) die bad_count ;;
esac
[ "${#n}" -le 5 ] && [ "$n" -le 10000 ] || die bad_count

# 临时目录:--tmp-parent 之下的新 0700 目录;之后任何失败都经 EXIT trap 清理
tmp=$(mktemp -d "$TMPP/kw-launch.XXXXXX") || die tmp_unsafe
# MUTATION-ANCHOR: M-WIRE-SH-NO-TRAP(退出与信号都必须清理样本与目录)
trap cleanup EXIT
trap 'on_signal 129' HUP
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
chmod 700 "$tmp"
phys=$(cd "$tmp" && pwd -P) || die tmp_unsafe
case /$phys/ in
*/.git/*) die tmp_unsafe ;;
esac
d=$phys
while [ -n "$d" ]; do
	[ ! -e "$d/.git" ] || die tmp_unsafe
	d=${d%/*}
done
[ ! -e /.git ] || die tmp_unsafe

# 样本:逐行写入 0600 文件(umask 已是 077)
: >"$tmp/samples.txt"
chmod 600 "$tmp/samples.txt"
i=0
while [ "$i" -lt "$n" ]; do
	IFS= read -r line || die bad_count
	case $line in
	*[[:cntrl:]]*) die bad_sample ;;
	*[![:space:]]*) ;;
	*) die bad_sample ;;
	esac
	[ "${#line}" -le 4096 ] || die bad_sample
	printf '%s\n' "$line"
	i=$((i + 1))
done >>"$tmp/samples.txt"
line=
# MUTATION-ANCHOR: M-WIRE-SH-TRAILING(样本之后必须恰好 EOF;多余字节拒)
extra=
if IFS= read -r extra || [ -n "$extra" ]; then
	die trailing_bytes
fi
cnt=$(wc -l <"$tmp/samples.txt")
[ "$((cnt + 0))" -eq "$n" ] || die bad_count

# 启动 kw。子 shell 里 exec:$! 就是 kw 自己的 PID,信号直达,不留中间 shell;
# 凭据只进该进程的环境(export),不进任何 argv。--samples 紧跟 `leak-scan run`,先于透传参数。
nd=${NODE%/*}
[ -z "$nd" ] || PATH=$PATH:$nd
# MUTATION-ANCHOR: M-WIRE-SH-KEY-ARGV(凭据只经环境进入 kw;不得出现在任何 argv)
# MUTATION-ANCHOR: M-WIRE-SH-EXEC(子 shell 内必须 exec,否则 $child 不是 kw、TERM 到不了 kw)
(
	export "$KEYENV=$cred"
	exec "$NODE" "$ENTRY" leak-scan run --samples "$tmp/samples.txt" "$@" </dev/null
) &
child=$!
cred=
unset cred
# MUTATION-ANCHOR: M-WIRE-SH-WAIT-LOOP(信号打断 wait 后必须等到 kw 真退出再清理,否则样本删了 kw 还在跑 / 成孤儿)
wait "$child" || rc=$?
while kill -0 "$child" 2>/dev/null; do
	wait "$child" || rc=$?
done
cleanup
[ "$sigrc" -eq 0 ] || rc=$sigrc
exit "$rc"
