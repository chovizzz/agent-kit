#!/bin/sh
# 容器里的 `kw`:只实现 remote-store 子命令(与 ssh-loopback 子进程同一入口)。
exec /usr/local/bin/node /opt/kw/remote-store-child.mjs /opt/kw/src /opt/kw "$@"
