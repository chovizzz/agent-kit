/**
 * 真 R2 上发布一致性套件的作业拆分(KW6 6b3-2):FM08(1000 个随机序列)单独一个作业,其余适用项一个作业。
 * 两份的并集须等于对象后端的适用集合且不相交——由离线闸 `test/object/real-conformance.test.ts` 钉住。
 */
import { applicableIds } from '../publish/conformance.js';
import type { ConfMode } from './env.js';

const ALL = applicableIds('base_bound', 'object');

export const CONF_REAL_IDS: Readonly<Record<ConfMode, readonly string[]>> = Object.freeze({
  main: Object.freeze(ALL.filter((id) => id !== 'FM08')),
  fm08: Object.freeze(['FM08']),
});

/** 单条用例时限:main 每条至多 1 小时;FM08 的 1000 个序列至多约 12 小时(与作业的步骤时限配套)。 */
export const CONF_REAL_TIMEOUT_MS: Readonly<Record<ConfMode, number>> = Object.freeze({
  main: 3_600_000,
  fm08: 43_000_000,
});
