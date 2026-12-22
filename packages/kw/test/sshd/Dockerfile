# KW6 6a3 ssh-sshd:一次性 sshd 容器(只供 test/sshd/run.sh 使用;只绑回环,跑完删除)。
# 远端 kw = 构建产物 + 与 ssh-loopback 相同的入口脚本;账号 uid 与宿主相同(挂载目录的属主核对)。
FROM node:22-alpine
ARG KW_UID=1000
RUN sed -i -E 's#https?://dl-cdn.alpinelinux.org#https://mirrors.aliyun.com#' /etc/apk/repositories \
 && apk add --no-cache openssh-server \
 && (deluser --remove-home node 2>/dev/null || true) \
 && (getent group "$KW_UID" >/dev/null || addgroup -g "$KW_UID" kwpub) \
 && adduser -D -u "$KW_UID" -G "$(getent group "$KW_UID" | cut -d: -f1)" -h /home/kwpub -s /bin/sh kwpub \
 && sed -i 's/^kwpub:!:/kwpub:*:/' /etc/shadow \
 && mkdir -p /etc/ssh/keys /srv/kw /opt/kw \
 && chmod 0755 /srv /srv/kw
COPY sshd_config /etc/ssh/sshd_config
COPY ssh_host_ed25519_key /etc/ssh/keys/ssh_host_ed25519_key
COPY authorized_keys /etc/ssh/keys/authorized_keys
COPY kw /opt/kw/
COPY kw-wrapper.sh /usr/local/bin/kw
RUN chmod 0600 /etc/ssh/keys/ssh_host_ed25519_key \
 && chmod 0644 /etc/ssh/keys/authorized_keys \
 && chmod 0755 /usr/local/bin/kw \
 && ln -sf /usr/local/bin/kw /usr/bin/kw \
 && chown -R root:root /opt/kw /etc/ssh \
 && chmod -R go-w /opt/kw
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
