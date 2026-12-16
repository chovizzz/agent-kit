/**
 * 结构化块(json / csv)规范呈现行里的值转义(CONTRACT §4.3 / §4.4):只转义反斜线、CR、LF。
 * 切块器与来源标签的引文校验(§19.16)共用这一个定义,不各持一份。
 */
export const escDisplay = (v: string): string =>
  v.replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
