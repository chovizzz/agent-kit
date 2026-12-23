import { gzipSync } from 'node:zlib';

/** 测试用 tgz 构造器(ustar + gzip):打包门禁的正例与各负例都由它造,不依赖 npm / tar 命令。 */
export type TarSpec = {
  path: string;
  data?: string | Uint8Array;
  /** tar 类型字符:'0' 常规文件(缺省)、'2' 符号链接、'5' 目录、'x' pax 扩展头 … */
  type?: string;
  mode?: number;
  linkname?: string;
  /** 故意写坏校验和。 */
  badChecksum?: boolean;
};

const writeStr = (h: Buffer, off: number, len: number, s: string): void => {
  const b = Buffer.from(s, 'utf8');
  if (b.length > len) throw new Error(`tar field too long: ${s}`);
  b.copy(h, off);
};
const writeOct = (h: Buffer, off: number, len: number, n: number): void =>
  writeStr(h, off, len, n.toString(8).padStart(len - 1, '0') + '\0');

function header(e: TarSpec, size: number): Buffer {
  const h = Buffer.alloc(512);
  let name = e.path;
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', name.length - 2);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  writeStr(h, 0, 100, name);
  writeOct(h, 100, 8, e.mode ?? 0o644);
  writeOct(h, 108, 8, 0);
  writeOct(h, 116, 8, 0);
  writeOct(h, 124, 12, size);
  writeOct(h, 136, 12, 0);
  h.fill(0x20, 148, 156);
  writeStr(h, 156, 1, e.type ?? '0');
  if (e.linkname !== undefined) writeStr(h, 157, 100, e.linkname);
  writeStr(h, 257, 6, 'ustar\0');
  writeStr(h, 263, 2, '00');
  writeStr(h, 345, 155, prefix);
  let sum = 0;
  for (const x of h) sum += x;
  if (e.badChecksum === true) sum += 1;
  writeStr(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return h;
}

export function makeTar(entries: readonly TarSpec[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data =
      e.data === undefined
        ? Buffer.alloc(0)
        : typeof e.data === 'string'
          ? Buffer.from(e.data, 'utf8')
          : Buffer.from(e.data);
    parts.push(header(e, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function makeTgz(entries: readonly TarSpec[]): Buffer {
  return gzipSync(makeTar(entries));
}

/** 一条 pax 记录:`<len> <key>=<value>\n`,len 含自身位数。 */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len)
    len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}
