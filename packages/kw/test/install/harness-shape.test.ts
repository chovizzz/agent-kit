/**
 * KW7 7b 走通脚本的形状(CONTRACT §21.9「容器与网络约束」,M-DIST-HARNESS-SHAPE)。不起容器,只读脚本与 Dockerfile:
 * 不建删网络、不发布端口、不提权、不动内核模块、不 prune;容器网络只许缺省或共享本次存放主机容器;
 * 删除只对经 `own` 登记(先核前缀)的对象做,trap 覆盖退出。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../helpers/deps.js';
import {
  cleanupViolations,
  harnessShapeViolations,
  sentinelViolations,
} from './walk/harness-shape.mjs';

const W = join(PKG_ROOT, 'test', 'install', 'walk');
const FILES = ['run.sh', 'Dockerfile.client', 'Dockerfile.remote'];
const read = (f: string): string => readFileSync(join(W, f), 'utf8');
const RUN = read('run.sh');

describe('M-DIST-HARNESS-SHAPE:走通脚本不建网络、不发布端口、不提权', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-HARNESS-SHAPE
  it.each(FILES)('%s 零违例', (f) => {
    expect(harnessShapeViolations(read(f))).toEqual([]);
  });

  it('不是空转:脚本里确有 docker run、共享网络命名空间与清理循环', () => {
    expect(RUN).toMatch(/"\$DOCKER" run -d --name/);
    expect(RUN).toContain('--network "container:$R"');
    expect(RUN).toMatch(/for r in \$OWNED_C; do "\$DOCKER" rm -f -v "\$r"/);
  });

  it('清理约束零违例:own 先核前缀,trap 覆盖退出,前缀含本次后缀', () => {
    expect(cleanupViolations(RUN)).toEqual([]);
  });

  const docker = '"$DOCKER" run -d --name "$C" "$IMG"';
  it.each([
    ['docker network create', '"$DOCKER" network create kw-x'],
    ['network rm', 'docker network rm bridge'],
    ['-p 发布端口', '"$DOCKER" run -d -p 2222:22 "$IMG"'],
    ['-p 连写', '"$DOCKER" run -d -p2222:22 "$IMG"'],
    ['-P 发布全部端口', '"$DOCKER" run -d -P "$IMG"'],
    ['--publish', '"$DOCKER" run -d --publish 2222:22 "$IMG"'],
    ['--privileged', `${docker} --privileged`],
    ['--cap-add', `${docker} --cap-add NET_ADMIN`],
    ['--device', `${docker} --device /dev/net/tun`],
    ['--network host', '"$DOCKER" run -d --network host "$IMG"'],
    ['--network 自建网络', '"$DOCKER" run -d --network=kwnet "$IMG"'],
    ['--net', '"$DOCKER" run -d --net host "$IMG"'],
    ['system prune', 'docker system prune -f'],
    ['volume prune', '"$DOCKER" volume prune --all -f'],
    ['modprobe', 'modprobe br_netfilter'],
    ['删除未登记的对象', '"$DOCKER" rm -f "$SOMEONE"'],
    ['删除未登记的卷', '"$DOCKER" volume rm "$V"'],
    ['续行里藏 -p', '"$DOCKER" run -d \\\n  -p 2222:22 \\\n  "$IMG"'],
  ])('负例:%s -> 判红', (_n, line) => {
    expect(harnessShapeViolations(`${RUN}\n${line}\n`).length).toBeGreaterThan(0);
  });

  it('注释里写规则不算违例', () => {
    expect(harnessShapeViolations('# 不跑 docker system prune,不用 -p\n')).toEqual([]);
  });

  it.each([
    ['own 去掉前缀核对', (t: string) => t.replace('"$PFX"-*) ;;', '*) ;;')],
    ['去掉 trap', (t: string) => t.replace('trap cleanup EXIT', 'true')],
    ['前缀不含后缀', (t: string) => t.replace('PFX="kw-walk-${SUFFIX}"', 'PFX="kw-walk"')],
  ])('负例(清理):%s -> 判红', (_n, f) => {
    const t = f(RUN);
    expect(t).not.toBe(RUN);
    expect(cleanupViolations(t).length).toBeGreaterThan(0);
  });
});

describe('M-DIST-WALK-SENTINEL:新增文件清单必须核到哨兵', () => {
  const CHECK = `grep -qx '/tmp/.kw-walk-sentinel' "$2" || fail "new-file listing is blind: sentinel missing"`;

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-SENTINEL
  it('run.sh 的 new_files 先写哨兵、再列清单、最后核哨兵', () => {
    expect(sentinelViolations(RUN)).toEqual([]);
  });

  it.each([
    ['哨兵核对换成 true', (t: string) => t.replace(CHECK, 'true')],
    ['核不到也不 fail', (t: string) => t.replace(CHECK, CHECK.replace(/\|\| fail .*$/, '|| true'))],
    [
      '核对挪到列清单之前',
      (t: string) =>
        t.replace(CHECK, 'true').replace('new_files() {\n', `new_files() {\n  ${CHECK}\n`),
    ],
    [
      '列清单行挪到核对之后,原处只剩注释',
      (t: string) =>
        t
          .replace('node /opt/kw-walk/walk-scan.mjs since', 'true')
          .replace(CHECK, `# walk-scan.mjs since 见下\n  ${CHECK}`),
    ],
    ['不写哨兵', (t: string) => t.replace('touch /tmp/.kw-walk-sentinel', 'true')],
  ])('负例:%s -> 判红', (_n, f) => {
    const t = f(RUN);
    expect(t).not.toBe(RUN);
    expect(sentinelViolations(t).length).toBeGreaterThan(0);
  });
});
