/**
 * D3a:前台 `rsi purge`(runPurge)对私有仓库改写 stay 的报告:一律退出 3,stderr 为固定文案(`RSI_FAIL_CLOSED reason=purge_incomplete stay=<码>` + `RSI_HINT`),
 * journal 原样、可 `--resume`;端口放行后 `--resume --write` 完成。b5 既有路径(无私有仓库)由 b5c-cmd 既有用例守住。
 */
import { describe, expect, it } from 'vitest';
import {
  PURGE_HUMAN_STAY_CODES,
  type PersonalAdvance,
  type PersonalPurgePort,
  type PurgeStayCode,
} from '../../../src/rsi/services/purge-engine.js';
import { readPurgeJournal } from '../../../src/rsi/services/purge-journal.js';
import { purgeInfoReporter } from '../../../src/rsi/purge.js';
import { makeSc, purge, type Sc } from '../b5c-fixture.js';
import { cleaned, frozen, planned, reduced, rewritten, verified } from './fixture.js';

const stay = (code: PurgeStayCode): PersonalAdvance => ({ kind: 'stay', code, hint: 'h' });
const port = (a: (record: unknown) => PersonalAdvance): PersonalPurgePort => ({
  probe: async () => 'present',
  advance: async (x) => a(x.record),
});
const journalPhase = async (sc: Sc): Promise<string | null> => {
  const r = await readPurgeJournal(sc.s.io);
  return r.state === 'present' ? r.journal.phase : null;
};

describe('前台 rsi purge 的 stay 报告', () => {
  it('需人处置类 stay → 退出 3,stderr 固定文案含 stay 码与 hint,journal 留在 tainted', async () => {
    for (const code of PURGE_HUMAN_STAY_CODES) {
      const sc = await makeSc(`pf-human-${code}-`);
      const r = await purge(sc, ['--excluded', '--write'], {
        personal: () => port(() => stay(code)),
      });
      expect(r.code, code).toBe(3);
      expect(r.err, code).toContain(`RSI_FAIL_CLOSED reason=purge_incomplete stay=${code}`);
      expect(r.err, code).toContain('RSI_HINT ');
      expect(await journalPhase(sc), code).toBe('tainted');
    }
  });

  it('暂态 stay(lock_busy)前台也是退出 3(不报告成功),journal 留存;端口放行后 --resume --write 完成并删除 journal', async () => {
    const sc = await makeSc('pf-transient-');
    const r = await purge(sc, ['--excluded', '--write'], {
      personal: () => port(() => stay('lock_busy')),
    });
    expect(r.code).toBe(3);
    expect(r.err).toContain('stay=lock_busy');
    expect(await journalPhase(sc)).toBe('tainted');
    const FWD = {
      frozen: reduced,
      reduced: planned,
      planned_rewrite: rewritten,
      rewritten: verified,
      verified: cleaned,
    };
    const walk: PersonalPurgePort = {
      probe: async () => 'present',
      advance: async (a) => {
        const mk = a.record === null ? frozen : FWD[a.record.state as keyof typeof FWD];
        return { kind: 'edge', next: { ...mk(), op_id: a.opId } };
      },
    };
    const r2 = await purge(sc, ['--resume', '--write'], { personal: () => walk });
    expect(r2.code).toBe(0);
    expect(await journalPhase(sc)).toBeNull();
  });
});

describe('报告项输出(provenance_unknown / shared_blob_retained)', () => {
  it('每项只报一次;id 不合形状的丢弃;路径按 JSON 字符串转义', () => {
    const lines: string[] = [];
    const rep = purgeInfoReporter((t) => lines.push(t));
    rep({
      provenanceUnknown: ['ra_aaaaaaaaaaaa', 'not-an-id\nRSI_FAKE'],
      sharedBlobRetained: [{ oid: 'a'.repeat(40), path: 'rules/a\nb.md' }],
    });
    rep({ provenanceUnknown: ['ra_aaaaaaaaaaaa'] });
    expect(lines).toEqual([
      'RSI_INFO provenance_unknown id=ra_aaaaaaaaaaaa\n',
      'RSI_INFO shared_blob_retained path="rules/a\\nb.md"\n',
    ]);
  });
});
