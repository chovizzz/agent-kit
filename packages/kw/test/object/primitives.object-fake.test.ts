/** KW6 §20.6 原语套件 `object-fake`:内存对象原语(按 §20.6 实现)。与 `test/object-real/` 同一份用例。 */
import { describeObjectPrimitives } from './primitives.js';
import { MemObjects } from './mem-store.js';

describeObjectPrimitives({
  name: 'object-fake',
  async space() {
    return { store: new MemObjects().store() };
  },
});
