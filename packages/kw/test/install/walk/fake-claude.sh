#!/bin/sh
# KW7 走通用的 `claude` 假件:不做任何注册,只把收到的参数逐行记到 HOME 下,由 run.sh 核命令形状。
printf '%s\n' "$@" >>"$HOME/kw-walk-claude.argv"
