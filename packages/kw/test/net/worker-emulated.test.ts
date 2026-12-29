/**
 * Worker 用例在本地模拟器上跑:Worker 经 `composeWorker`(部署环境解析 + 真 `object/s3.ts` 只读客户端与签名)
 * 连回环上的 `s3-test-server`,版本由真发布代码写入。读轨迹与故障注入在发送端(传输层),不碰被测代码。
 * 模拟器的结果不作为真 R2 的证据(6b3)。
 */
import { afterAll, beforeAll } from 'vitest';
import { createS3ObjectStore } from '../../src/object/s3.js';
import type { HttpSend } from '../../src/object/s3.js';
import { WORKER_ENV, composeWorker } from '../../worker/index.js';
import { ENDPOINT } from '../object/env.js';
import { EMU_ID, EMU_VALUE, emuSigner, startEmulator } from '../helpers/s3-emu.js';
import type { Emulator } from '../helpers/s3-emu.js';
import { rateDouble } from '../worker/rate-double.js';
import { describeWorkerSuite } from '../worker/suite.js';
import { PROJECT } from '../worker/world.js';
import type { ReadHook, Side, WorkerLab } from '../worker/world.js';

let emu: Emulator;
let n = 0;

beforeAll(async () => {
  emu = await startEmulator(new URL(ENDPOINT).host);
});
afterAll(async () => {
  await emu.close();
});

/** 发送端上的轨迹:路径 `/<桶>/<键>` 或 `/<桶>?list-type=2&prefix=…` -> `<side> <键>` / `<side> list:<前缀>`。 */
function traced(sides: Record<string, Side>, hook: ReadHook): HttpSend {
  return async (req) => {
    const [path = '', qs = ''] = req.path.split('?');
    const rest = path.slice(1);
    const slash = rest.indexOf('/');
    const side = sides[slash < 0 ? rest : rest.slice(0, slash)];
    if (side === undefined) throw new Error('unexpected bucket');
    const key =
      slash < 0
        ? `list:${new URLSearchParams(qs).get('prefix') ?? ''}`
        : decodeURIComponent(rest.slice(slash + 1));
    await hook(side, req.method === 'GET' ? key : `WRITE ${key}`);
    return emu.send(req);
  };
}

const lab: WorkerLab = {
  name: 'emulated',
  async fresh() {
    await emu.server.reset();
    const bucket = `kw-wk-${++n}`;
    const names: Record<Side, string> = { versions: bucket, auth: `${bucket}-auth` };
    await emu.bucket(names.versions);
    await emu.bucket(names.auth);
    const clock = { now: () => new Date() };
    return {
      bucket,
      versions: createS3ObjectStore(
        { origin: ENDPOINT, bucket, region: 'auto', ...emuSigner() },
        { send: emu.send, clock },
      ),
      async put(side, key, bytes) {
        await emu.server.putObjects(names[side], [{ key, body: Buffer.from(bytes) }]);
      },
      del: (side, key) => emu.remove(names[side], key),
      worker: (o) =>
        composeWorker(
          {
            [WORKER_ENV.project]: PROJECT,
            [WORKER_ENV.corpusClass]: o.corpusClass,
            [WORKER_ENV.endpoint]: ENDPOINT,
            [WORKER_ENV.bucket]: bucket,
            [WORKER_ENV.readId]: EMU_ID,
            [WORKER_ENV.readValue]: EMU_VALUE,
            [WORKER_ENV.rateLimit]: o.rate ?? rateDouble(o.now),
          },
          {
            send: traced({ [names.versions]: 'versions', [names.auth]: 'auth' }, o.hook),
            now: o.now,
            log: o.log,
          },
        ),
    };
  },
};

describeWorkerSuite(lab);
