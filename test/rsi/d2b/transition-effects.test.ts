/**
 * D2 S1-b:`growth_transition_effects_audit_only`——增影响转移(`shadow_to_canary` / `deploy_none_to_injected`)本身只产生「提交生命周期 + 审计」两类效果,
 * 不产生任何授予 / 注入类副作用(授予是汇点 `grantCanary` 的事,经 pass 与提交前复核;转移引擎不碰 `canary.json`)。期望值手写。
 */
import { describe, expect, it } from 'vitest';
import { isRefusal, transition } from '../../../src/rsi/personal/transition.js';
import { E, ctxFor, rec } from '../personal/transition-fixture.js';

describe('growth_transition_effects_audit_only', () => {
  it('shadow → canary(shadow_promote):effects 恰为 commit_lifecycle + append_audit', () => {
    const r = rec('shadow');
    const res = transition(r, E.promote(), ctxFor(r));
    expect(isRefusal(res)).toBe(false);
    if (isRefusal(res)) return;
    expect(res.next.lifecycle).toBe('canary');
    expect(res.effects.map((x) => x.type).sort()).toEqual(['append_audit', 'commit_lifecycle']);
  });

  it('deploy none → injected(deploy_inject):effects 恰为 commit_lifecycle + append_audit', () => {
    const r = rec('canary');
    const res = transition(r, E.inject('claude'), ctxFor(r));
    expect(isRefusal(res)).toBe(false);
    if (isRefusal(res)) return;
    expect(res.next.deploy.claude).toBe('injected');
    expect(res.effects.map((x) => x.type).sort()).toEqual(['append_audit', 'commit_lifecycle']);
  });
});
