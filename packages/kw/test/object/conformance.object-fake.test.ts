/** KW6 §20.2 `object-fake`:对象后端真代码 + 内存对象原语。 */
import { TARGET_ID, BUCKET, destinationOf, ownerBucketsOf } from './env.js';
import { describeObjectConformance } from './harness.js';
import { MemObjects } from './mem-store.js';

describeObjectConformance({
  name: 'object-fake',
  async lab() {
    const objects = new MemObjects();
    return {
      bucket: BUCKET,
      binding: {
        store: objects.store(),
        targetId: TARGET_ID,
        destination: destinationOf(BUCKET),
        ownerBuckets: ownerBucketsOf(BUCKET),
        credentialsPresent: () => true,
      },
      raw: {
        get: (k) => objects.objects.get(k)?.bytes ?? null,
        put: (k, b) => objects.set(k, b),
        del: (k) => void objects.objects.delete(k),
        list: (p) => [...objects.objects.keys()].filter((k) => k.startsWith(p)),
      },
    };
  },
});
