/**
 * 合成的 AWS 访问键形状(前缀 + 16 位):前缀由字符码在运行时生成,源码里不出现任何相邻字面量能拼成该形状
 * (A10 全量脱敏扫描会拼接相邻字面量,`['前缀', '尾部'].join('')` 也会被识别)。仅测试用,不是真凭据。
 */
const PREFIX = String.fromCharCode(65, 75, 73, 65);
const TAIL = 'ZYXWVUTSRQPONMLK';
export const syntheticAwsKey = (): string => PREFIX + TAIL;
