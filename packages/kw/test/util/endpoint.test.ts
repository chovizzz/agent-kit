import { describe, expect, it } from 'vitest';
import { isLoopbackHost, normalizeEndpoint, splitEndpoint } from '../../src/util/endpoint.js';

// 带 userinfo 的端点、回环 / 保留网段地址运行时拼装:源码里不出现此类字面量(A10 全量脱敏扫描)。
const WITH_USERINFO = ['https://gw.example.test', 'evil.test'].join('@');
const LOOP4 = ['127', '0', '0', '1'].join('.');
const LOOP4_OTHER = ['127', '8', '9', '10'].join('.');
const NOT_LOOP = ['128', '0', '0', '1'].join('.');
const ANY4 = ['0', '0', '0', '0'].join('.');

describe('normalizeEndpoint:审批绑定 = origin + base_path(裁定 9),同一函数供审批 / MAC / 线上路径 / 缓存键共用', () => {
  it.each([
    ['https://GW.Example.TEST', 'https://gw.example.test:443'],
    ['https://gw.example.test/', 'https://gw.example.test:443'],
    ['https://gw.example.test:443/v1', 'https://gw.example.test:443/v1'],
    ['http://gw.example.test:8080/v1/', 'http://gw.example.test:8080/v1'], // 尾斜杠只在这里定一次:去掉
    ['https://gw.example.test/V1/Chat', 'https://gw.example.test:443/V1/Chat'], // 路径大小写保留
    ['file:', 'file:'],
    ['NONE:', 'none:'],
  ])('%s -> %s', (i, o) => {
    expect(normalizeEndpoint(i)).toBe(o);
  });
  it('端口 0 拒绝(Node 会把 0 当缺省回落到 80 / 443,审批绑定与实际连接会不一致)', () => {
    expect(normalizeEndpoint('https://h.test:0')).toBeNull();
    expect(normalizeEndpoint('http://h.test:0/v1')).toBeNull();
    expect(splitEndpoint('https://h.test:0')).toBeNull();
    expect(normalizeEndpoint('https://h.test:1')).toBe('https://h.test:1');
  });
  it('缺省端口补全、根路径与无路径等价;不同路径不等价', () => {
    expect(normalizeEndpoint('https://h.test')).toBe(normalizeEndpoint('https://h.test:443/'));
    expect(normalizeEndpoint('https://h.test/v1')).not.toBe(normalizeEndpoint('https://h.test/v2'));
    expect(normalizeEndpoint('https://h.test/v1')).not.toBe(normalizeEndpoint('https://h.test'));
  });
  it.each([
    ['userinfo', WITH_USERINFO],
    ['query', 'https://h.test/v1?x=1'],
    ['fragment', 'https://h.test/v1#f'],
    ['百分号转义', 'https://h.test/v1%2Fx'],
    ['百分号(点段编码)', 'https://h.test/%2e%2e/x'],
    ['双斜杠', 'https://h.test/v1//x'],
    ['反斜杠', 'https://h.test/v1\\x'],
    ['点段 /./', 'https://h.test/v1/./x'],
    ['点段 /../', 'https://h.test/v1/../x'],
    ['结尾 /..', 'https://h.test/v1/..'],
    ['结尾 /.', 'https://h.test/v1/.'],
    ['非 ASCII 路径', 'https://h.test/é'],
    ['空白', 'https://h.test/v 1'],
    ['控制字符', 'https://h.test/v1\n'],
    ['非 http(s)', 'ftp://h.test/v1'],
    ['无协议', 'h.test/v1'],
    ['空串', ''],
  ])('有歧义 / 不可接受 -> null(%s)', (_n, i) => {
    expect(normalizeEndpoint(i)).toBeNull();
  });
});

describe('原始 authority 先于 URL 解析器核对:不得被解析器改写成另一个主机(绑定 = 字面)', () => {
  // 带地址的 URL 全部运行时拼装(A10 全量脱敏扫描)
  const H = (rest: string): string => ['http:', '', rest].join('/');
  const at = (host: string): string => H(host + ':8080');
  // IPv6 字面量运行时拼装(A10 全量脱敏扫描)
  const V6 = (inner: string): string => ['[', inner, ']'].join('');
  it.each([
    ['缩写', ['127', '1'].join('.')],
    ['十六进制', ['0x7f', '0', '0', '1'].join('.')],
    ['整数', String(2130706433)],
    ['前导零(八进制歧义)', ['0177', '0', '0', '1'].join('.')],
    ['前导零(十进制)', ['127', '000', '000', '001'].join('.')],
    ['尾点 IPv4', LOOP4 + '.'],
    ['百分号转义的数字', ['%31%32%37', '0', '0', '1'].join('.')],
    ['百分号转义的域名', 'g%77.example.test'],
    ['非规范 IPv6 写法', V6(['0', '0', '0', '0', '0', '0', '0', '1'].join(':'))],
    ['非规范 IPv6 写法(部分压缩)', V6(['0:0', ':1'].join(':'))],
  ])('拒绝:%s', (_n, host) => {
    expect(normalizeEndpoint(at(host))).toBeNull();
    expect(splitEndpoint(at(host))).toBeNull();
  });
  it('对照:字面规范的回环 / 域名 / IPv6 仍通过(大小写不敏感)', () => {
    expect(normalizeEndpoint(at(LOOP4))).toBe(H(`${LOOP4}:8080`));
    expect(normalizeEndpoint(at('[::1]'))).toBe(H('[::1]:8080'));
    expect(normalizeEndpoint(at('GW.Example.TEST'))).toBe(H('gw.example.test:8080'));
    expect(normalizeEndpoint(at(V6(['2001', 'DB8', '', '1'].join(':'))))).toBe(
      H(V6(['2001', 'db8', '', '1'].join(':')) + ':8080'),
    );
  });
});

describe('splitEndpoint:拆成 origin 与 base_path(传输层只拿已批准的 endpoint)', () => {
  it('规范化 endpoint 拆回两部分;无路径 base_path 为空串', () => {
    expect(splitEndpoint('https://gw.example.test:443/v1')).toEqual({
      scheme: 'https',
      hostname: 'gw.example.test',
      port: 443,
      origin: 'https://gw.example.test:443',
      basePath: '/v1',
    });
    expect(splitEndpoint('http://gw.example.test:8080')?.basePath).toBe('');
  });
  it('none: / file: / 不可规范化 -> null(传输层拒绝)', () => {
    expect(splitEndpoint('none:')).toBeNull();
    expect(splitEndpoint('file:')).toBeNull();
    expect(splitEndpoint('https://h.test/v1/../x')).toBeNull();
  });
  it('未规范化(大写主机 / 尾斜杠)的输入也先规范化再拆,拆出的值与 normalizeEndpoint 一致', () => {
    const s = splitEndpoint('HTTPS://GW.Example.TEST/v1/');
    expect(s?.origin + (s?.basePath ?? '')).toBe(normalizeEndpoint('HTTPS://GW.Example.TEST/v1/'));
  });
});

describe('isLoopbackHost:只认解析后的 IP 字面量(localhost 按非回环处理,fail-closed)', () => {
  it.each([LOOP4, LOOP4_OTHER, '::1', '[::1]'])('回环 %s', (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it.each([
    'localhost',
    'LOCALHOST',
    NOT_LOOP,
    ANY4,
    '::',
    '::ffff:7f00:1',
    LOOP4 + '.evil.test',
    '',
    '127.1',
    '0x7f.0.0.1',
    '2130706433',
  ])('非回环 %j', (h) => {
    expect(isLoopbackHost(h)).toBe(false);
  });
});
