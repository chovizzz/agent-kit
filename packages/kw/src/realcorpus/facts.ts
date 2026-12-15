/**
 * 公开例外事实表(CONTRACT §19.2 / §19.3):端点数据留存、日志是否含正文、可见范围、是否转发第三方四项。
 * **代码常量,恒为四个 `unconfirmed`**:配置不接受(`egress.real_corpus.endpoint_facts` 出现即 `not_configurable`),
 * 也不随 run 的结果、授权链闭合与否而变化;改变它 = 新契约增补 + 代码改动(测试钉摘要)。
 */
import { sha256Canonical } from '../util/hash.js';

export type FactStatus = 'unconfirmed';
export type EndpointFacts = {
  readonly retention: FactStatus;
  readonly logs_include_body: FactStatus;
  readonly visibility_scope: FactStatus;
  readonly third_party_forwarding: FactStatus;
};

// MUTATION-ANCHOR: M-RC-FACTS-NOT-UPGRADED(任一项改成别的取值 -> 常量摘要用例与逐项断言红)
const FACTS: EndpointFacts = Object.freeze({
  retention: 'unconfirmed',
  logs_include_body: 'unconfirmed',
  visibility_scope: 'unconfirmed',
  third_party_forwarding: 'unconfirmed',
});

/** 钉在测试里的摘要(规范 JSON);常量被改动即红。 */
export const PUBLIC_EXCEPTION_FACTS_DIGEST = sha256Canonical(FACTS);

/** 与每份报告 / 状态输出同行的固定说明(§19.3):公开语料专用,未确认项未满足。 */
export const PUBLIC_EXCEPTION_NOTE = '公开语料专用,未确认项未满足';

/** 返回深冻结的常量本身(四项都是字符串,`FACTS` 已冻结):签发物里的 `endpoint_facts` 改不动,也不会有可变副本。 */
export const publicExceptionFacts = (): EndpointFacts => FACTS;
