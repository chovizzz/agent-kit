/**
 * 真 R2 上发布一致性套件的作业拆分(KW6 6b3-2):FM08(1000 个随机序列)单独一个作业,其余适用项一个作业。
 * 两份的并集须等于对象后端的适用集合且不相交——由离线闸 `test/object/real-conformance.test.ts` 钉住。
 */
import { applicableIds } from '../publish/conformance.js';
import type { ConfMode, ConfPart } from './env.js';

const ALL = applicableIds('base_bound', 'object');
const MAIN = Object.freeze(ALL.filter((id) => id !== 'FM08'));

/**
 * main 的五份(作业逐份跑,每份一个步骤):按真 R2 实测(6b3-2 r3:CF01–CF10 合计约 25 分钟,一个用例台 1.5–4.5
 * 分钟)与各项的用例台数估算,每份目标 ≤40 分钟。五份不相交、并集 = main,由离线闸钉住。
 */
export const CONF_REAL_PARTS: Readonly<Record<ConfPart, readonly string[]>> = Object.freeze({
  p1: Object.freeze([
    'CF01',
    'CF02',
    'CF03',
    'CF04',
    'CF05b',
    'CF06',
    'CF07',
    'CF08',
    'CF09',
    'CF10',
  ]),
  p2: Object.freeze(['FM01']),
  p3: Object.freeze(['FM02', 'FM03', 'FM04', 'FM05', 'FM06']),
  p4: Object.freeze(['FM07', 'FM09', 'FM10', 'FM11', 'FM13']),
  // MUTATION-ANCHOR: M-CONF-PARTS-COVER
  p5: Object.freeze(['FM14', 'FM15', 'FM16', 'FM17', 'FM18', 'FM19']),
});

export const CONF_REAL_IDS: Readonly<Record<ConfMode, readonly string[]>> = Object.freeze({
  main: MAIN,
  fm08: Object.freeze(['FM08']),
  ...CONF_REAL_PARTS,
});

/** 单条用例时限:main 与各份每条至多 1 小时;FM08 的 1000 个序列至多约 12 小时(与作业的步骤时限配套)。 */
export const CONF_REAL_TIMEOUT_MS: Readonly<Record<ConfMode, number>> = Object.freeze({
  main: 3_600_000,
  fm08: 43_000_000,
  p1: 3_600_000,
  p2: 3_600_000,
  p3: 3_600_000,
  p4: 3_600_000,
  p5: 3_600_000,
});
