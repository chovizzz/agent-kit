import { afterEach, describe, expect, it } from 'vitest';
import { parseCassette, startReplayServer } from '../helpers/replay-server.js';
import type { ReplayServer } from '../helpers/replay-server.js';
import { KEY, VENDORS } from '../helpers/http-adapter-env.js';
import type { Variant } from '../helpers/http-adapter-env.js';
import { callOf, composeReal } from '../helpers/real-compose-env.js';

/** S5.0:组合根按 `model.protocol` 选编解码;缺省保持聊天补全(M-RESP-DEFAULT-PROTOCOL)。 */
const live: ReplayServer[] = [];
afterEach(async () => {
  for (const s of live.splice(0)) await s.close({ allowMismatch: true }).catch(() => undefined);
});
const serve = async (v: Variant): Promise<ReplayServer> => {
  const vendor = VENDORS[v];
  const s = await startReplayServer(
    parseCassette({
      steps: [
        { respond: { status: 200, body: JSON.stringify(vendor.ok('T', vendor.usage(1, 1))) } },
      ],
    }),
    { expectCred: vendor.auth(KEY) },
  );
  live.push(s);
  return s;
};

describe('组合根的协议选择', () => {
  it('缺省(gateway)走 /chat/completions', async () => {
    const A = await serve('gateway');
    const c = await composeReal('gateway', A.origin);
    expect(await callOf(c)).toMatchObject({ kind: 'ok', text: 'T' });
    expect(A.requests.map((r) => r.path)).toEqual(['/chat/completions']);
  });
  it('model.protocol=responses 走 /responses,结果与用量照常解出', async () => {
    const A = await serve('gateway-responses');
    const c = await composeReal('gateway-responses', A.origin);
    expect(await callOf(c)).toMatchObject({
      kind: 'ok',
      text: 'T',
      usage: { kind: 'exact', input_tokens: 1, output_tokens: 1 },
    });
    expect(A.requests.map((r) => r.path)).toEqual(['/responses']);
  });
});
