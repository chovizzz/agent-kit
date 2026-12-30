import { describe, expect, it } from 'vitest';
import { extractUser } from '../../src/model/extract.js';
import { judgePromptOf, judgeUser } from '../../src/model/judge.js';
import { createProvenance, judgeRequestOf } from '../../src/model/provenance.js';
import type { Provenance } from '../../src/model/provenance.js';
import { createSyntheticProvenance } from '../../src/model/synthetic-provenance.js';
import type { SendSpec, SourceRecord } from '../../src/ports/provenance.js';
import type { SourceSubject } from '../../src/ports/types.js';
import {
  chunkOf,
  CORPUS,
  CTX_V,
  CTX_X,
  FILE,
  FILE_SHA,
  GRANT,
  judgeReqOf,
  payloadOf,
  QUOTE,
} from '../helpers/provenance-env.js';

/** KW5-X(CONTRACT §29):来源标签实例只放行与通过物相同的主体声明。 */
const CRANE: SourceSubject = { type: 'service', key: 'Paper Crane' };
const BOAT: SourceSubject = { type: 'service', key: 'Paper Boat' };
const instance = (subject?: SourceSubject): Provenance =>
  createProvenance({
    grantSha256: GRANT,
    corpusSha256: CORPUS,
    files: new Map([[FILE, FILE_SHA]]),
    templates: { extract_system: 'sys x', verify_system: judgePromptOf(true).system },
    ...(subject ? { subject } : {}),
  });
const declared = (s?: SourceSubject) => (s ? { source_subject: s } : {});

describe('真语料实例', () => {
  it('同一份声明:装配字节等于不带标签时的请求,且通过最终校验', () => {
    const p = instance(CRANE);
    const c = chunkOf(declared({ key: CRANE.key, type: CRANE.type }));
    const rec = p.recordChunk(c) as SourceRecord;
    const x = p.gate.assemble(p.extractSend(rec), CTX_X);
    if (!x.ok) throw new Error(x.reason);
    expect(x.user).toBe(extractUser(c));
    expect(p.gate.verify(payloadOf(x, CTX_X))).toEqual({ ok: true });
    p.recordCandidate(rec, QUOTE);
    const req = judgeReqOf(declared(CRANE));
    const v = p.gate.assemble(p.verifySend(req) as SendSpec, CTX_V);
    if (!v.ok) throw new Error(v.reason);
    expect(v.user).toBe(judgeUser(req));
    expect(p.gate.verify(payloadOf(v, CTX_V))).toEqual({ ok: true });
  });
  it('块带的声明与批准的不同(换、缺、多)-> 不签发', () => {
    for (const [approved, got] of [
      [CRANE, BOAT],
      [CRANE, undefined],
      [undefined, CRANE],
    ] as const)
      expect(instance(approved).recordChunk(chunkOf(declared(got)))).toBeNull();
  });
  it('判定请求带的声明与批准的不同 -> 零请求', () => {
    for (const [approved, got] of [
      [CRANE, BOAT],
      [CRANE, undefined],
      [undefined, CRANE],
    ] as const) {
      const p = instance(approved);
      const rec = p.recordChunk(chunkOf(declared(approved))) as SourceRecord;
      p.recordCandidate(rec, QUOTE);
      expect(p.verifySend(judgeReqOf(declared(approved)))).not.toBeNull();
      expect(p.verifySend(judgeReqOf(declared(got)))).toBeNull();
    }
  });
  it('绕过 verifySend 直接交给装配:声明不同仍拒', () => {
    const p = instance(CRANE);
    const rec = p.recordChunk(chunkOf(declared(CRANE))) as SourceRecord;
    const ok = p.recordCandidate(rec, QUOTE) as SourceRecord;
    for (const s of [BOAT, undefined])
      expect(
        p.gate.assemble(
          { send: 'verify', chunk: rec, candidate: ok, request: judgeReqOf(declared(s)) },
          CTX_V,
        ),
      ).toEqual({ ok: false, reason: 'layout' });
  });
  it('最终载荷里的声明被改一个字符 -> 拒(抽取头与判定收尾各一处)', () => {
    const p = instance(CRANE);
    const rec = p.recordChunk(chunkOf(declared(CRANE))) as SourceRecord;
    p.recordCandidate(rec, QUOTE);
    const x = p.gate.assemble(p.extractSend(rec), CTX_X);
    const v = p.gate.assemble(p.verifySend(judgeReqOf(declared(CRANE))) as SendSpec, CTX_V);
    if (!x.ok || !v.ok) throw new Error('fixture');
    for (const [asm, ctx] of [
      [x, CTX_X],
      [v, CTX_V],
    ] as const) {
      const user = asm.user.replace('Paper Crane', 'Paper Crank');
      expect(user).not.toBe(asm.user);
      expect(p.gate.verify(payloadOf(asm, ctx, { user }))).toEqual({ ok: false, reason: 'bytes' });
    }
  });
});

describe('判定请求形状', () => {
  it('声明只收恰好两个字符串键的数据属性', () => {
    expect(judgeRequestOf(judgeReqOf(declared(CRANE)))).toEqual(judgeReqOf(declared(CRANE)));
    expect(judgeRequestOf(judgeReqOf())).not.toHaveProperty('source_subject');
    for (const s of [
      undefined,
      null,
      'x',
      {},
      { type: 'a' },
      { type: 'a', key: 1 },
      { ...CRANE, n: 1 },
    ])
      expect(judgeRequestOf({ ...judgeReqOf(), source_subject: s }), JSON.stringify(s)).toBeNull();
    const getter = Object.defineProperty({ type: 'a' }, 'key', {
      enumerable: true,
      get: () => 'b',
    });
    expect(judgeRequestOf({ ...judgeReqOf(), source_subject: getter })).toBeNull();
  });
});

describe('合成批实例', () => {
  const pair = { id: 'p1', ...judgeReqOf(declared(CRANE)) };
  const p = createSyntheticProvenance({
    pairsSha256: 'd'.repeat(64),
    pairs: [pair],
    verifySystem: judgePromptOf(true).system,
  });
  it('对集里的声明随请求发出并通过校验;换掉或去掉声明的请求不是集内的对', () => {
    const send = p.verifySend(judgeReqOf(declared(CRANE)));
    expect(send).not.toBeNull();
    const asm = p.gate.assemble(send as SendSpec, CTX_V);
    if (!asm.ok) throw new Error(asm.reason);
    expect(asm.user).toBe(judgeUser(judgeReqOf(declared(CRANE))));
    expect(p.gate.verify(payloadOf(asm, CTX_V))).toEqual({ ok: true });
    const user = asm.user.replace('Paper Crane', 'Paper Crank');
    expect(p.gate.verify(payloadOf(asm, CTX_V, { user }))).toEqual({ ok: false, reason: 'bytes' });
    for (const s of [BOAT, undefined]) expect(p.verifySend(judgeReqOf(declared(s)))).toBeNull();
  });
});
