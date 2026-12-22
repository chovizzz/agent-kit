import { describe, expect, it } from 'vitest';
import { buildExtractKey, extractCacheKey } from '../../src/cache/key.js';
import type { ExtractKeyInput, ExtractRun } from '../../src/cache/key.js';
import { CHUNKER_VERSION, CONTRACT_VERSION } from '../../src/util/versions.js';
import { EXTRACT_PROMPT_VERSION } from '../../src/model/extract.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import type { Chunk } from '../../src/ports/types.js';

/** C5.1:键由 11 项构成(固定判别 kind: 'extract' + 下面 10 项输入);各变一项 -> 键变;账号 / 凭据不在键里(构造不出)。 */
const base: ExtractKeyInput = {
  chunk_text_sha256: sha256Hex('块文本'),
  chunker_version: 'ck-1',
  prompt_version: 'p-1',
  contract_version: 1,
  adapter: 'gateway',
  model: 'm-x',
  temperature: 0,
  max_output_tokens: 512,
  destination_sha256: sha256Hex('https://gw.example/v1'),
  system_sha256: sha256Hex('system-1'),
};

describe('C5.1 抽取缓存键:各变一项 -> 键变', () => {
  const k0 = extractCacheKey(base);
  it('键是 64 位小写十六进制;同输入同键(确定性)', () => {
    expect(k0).toMatch(/^[0-9a-f]{64}$/);
    expect(extractCacheKey({ ...base })).toBe(k0);
  });
  const variants: Array<[string, Partial<ExtractKeyInput>]> = [
    ['块文本摘要', { chunk_text_sha256: sha256Hex('块文本2') }],
    ['chunker_version', { chunker_version: 'ck-2' }],
    ['prompt_version', { prompt_version: 'p-2' }],
    ['contract_version', { contract_version: 2 }],
    ['adapter', { adapter: 'claude-api' }],
    ['模型名', { model: 'm-y' }],
    ['temperature', { temperature: 0.2 }],
    ['max_output_tokens', { max_output_tokens: 513 }],
    ['抽取系统提示词摘要(换实体表 / 枚举)', { system_sha256: sha256Hex('system-2') }],
    ['目的地摘要(换网关或换路径)', { destination_sha256: sha256Hex('https://gw.example/v2') }],
  ];
  for (const [name, over] of variants)
    it(`变 ${name} -> 键变`, () => {
      expect(extractCacheKey({ ...base, ...over })).not.toBe(k0);
    });
  it('键只由这 10 项决定:多传的字段(账号 / 凭据 / 端点)构造不出也不影响(运行时忽略)', () => {
    const polluted = { ...base, account: 'acct-2', api_key: 'k', endpoint: 'https' + '://x' };
    expect(extractCacheKey(polluted as ExtractKeyInput)).toBe(k0);
  });
});

const chunk = (text: string): Pick<Chunk, 'text'> => ({ text });
const run: ExtractRun = {
  adapter: 'gateway',
  model: 'm-x',
  temperature: 0,
  max_output_tokens: 512,
  endpoint: 'https://gw.example/v1',
  system: 'system-1',
};

describe('S5.0 抽取缓存键与协议(CONTRACT §19.11)', () => {
  it('缺省协议的键 = 不含协议字段的手算键(协议键只在 responses 时出现)', () => {
    // 独立于实现:按不含协议键的字段集合手算
    const old = sha256Hex(
      canonicalJson({
        kind: 'extract',
        chunk_text_sha256: base.chunk_text_sha256,
        chunker_version: base.chunker_version,
        prompt_version: base.prompt_version,
        contract_version: base.contract_version,
        adapter: base.adapter,
        model: base.model,
        temperature: base.temperature,
        max_output_tokens: base.max_output_tokens,
        destination_sha256: base.destination_sha256,
        system_sha256: base.system_sha256,
      }),
    );
    expect(extractCacheKey(base)).toBe(old);
    expect(extractCacheKey({ ...base, protocol: undefined })).toBe(old);
    const k = extractCacheKey(base);
    expect(extractCacheKey({ ...base, protocol: undefined })).toBe(k);
    expect(buildExtractKey(chunk('x'), run)).toBe(
      buildExtractKey(chunk('x'), { ...run, protocol: undefined }),
    );
  });
  it('responses 与缺省的键不同(切协议不共享缓存条目);同协议同键', () => {
    const k = extractCacheKey(base);
    const kr = extractCacheKey({ ...base, protocol: 'responses' });
    expect(kr).not.toBe(k);
    expect(extractCacheKey({ ...base, protocol: 'responses' })).toBe(kr);
    expect(buildExtractKey(chunk('x'), { ...run, protocol: 'responses' })).not.toBe(
      buildExtractKey(chunk('x'), run),
    );
  });
});

describe('buildExtractKey:常量版本与目的地规范化(M-CACHE-KEY-VERSIONS / M-CACHE-KEY-MODEL)', () => {
  it('等于用常量版本 + 目的地规范化摘要手算的键', () => {
    const want = extractCacheKey({
      chunk_text_sha256: sha256Hex('块文本'),
      chunker_version: CHUNKER_VERSION,
      prompt_version: EXTRACT_PROMPT_VERSION,
      contract_version: CONTRACT_VERSION,
      adapter: 'gateway',
      model: 'm-x',
      temperature: 0,
      max_output_tokens: 512,
      destination_sha256: sha256Hex('https://gw.example:443/v1'),
      system_sha256: sha256Hex('system-1'),
    });
    expect(buildExtractKey(chunk('块文本'), run)).toBe(want);
  });
  it('尾斜杠等规范化等价的端点 -> 同键;换 origin / 换 base_path -> 键变', () => {
    const k = buildExtractKey(chunk('块文本'), run);
    expect(buildExtractKey(chunk('块文本'), { ...run, endpoint: 'https://gw.example/v1/' })).toBe(
      k,
    );
    expect(
      buildExtractKey(chunk('块文本'), { ...run, endpoint: 'https://gw2.example/v1' }),
    ).not.toBe(k);
    expect(
      buildExtractKey(chunk('块文本'), { ...run, endpoint: 'https://gw.example/v2' }),
    ).not.toBe(k);
    expect(
      buildExtractKey(chunk('块文本'), { ...run, endpoint: 'https://gw.example:8443/v1' }),
    ).not.toBe(k);
  });
  it('端点为空 / 不可规范化 -> null(调用方绕过缓存,不读不写)', () => {
    expect(buildExtractKey(chunk('x'), { ...run, endpoint: '' })).toBeNull();
    expect(buildExtractKey(chunk('x'), { ...run, endpoint: 'https' + '://u:p@h/x' })).toBeNull();
  });
  it('每个常量都参与:缺失任一版本的键 != 带版本的键', () => {
    const full = buildExtractKey(chunk('t'), run);
    const noChunker = extractCacheKey({
      chunk_text_sha256: sha256Hex('t'),
      chunker_version: '',
      prompt_version: EXTRACT_PROMPT_VERSION,
      contract_version: CONTRACT_VERSION,
      adapter: 'gateway',
      model: 'm-x',
      temperature: 0,
      max_output_tokens: 512,
      destination_sha256: sha256Hex('https://gw.example:443/v1'),
      system_sha256: sha256Hex('system-1'),
    });
    expect(noChunker).not.toBe(full);
    expect(CHUNKER_VERSION).not.toBe('');
  });
});
