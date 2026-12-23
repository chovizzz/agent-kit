/** 内存对象原语(按 §20.6 P1–P3、P5 的语义):object-fake harness 与单元用例用。只替换原语,后端实现是真代码。 */
import type {
  ObjectAuthPurgeStore,
  ObjectPurgeStore,
  ObjectStore,
  ObjectValue,
} from '../../src/object/port.js';

export class MemObjects {
  objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  /** 每次原语调用:`<方法> <键或前缀>`(零写断言)。 */
  calls: string[] = [];
  private serial = 0;

  set(key: string, bytes: Uint8Array): void {
    this.objects.set(key, { bytes, etag: `"m${++this.serial}"` });
  }

  store(): ObjectStore {
    const value = (key: string): ObjectValue | null => {
      const o = this.objects.get(key);
      return o === undefined ? null : { bytes: o.bytes, etag: o.etag };
    };
    return {
      get: async (key) => {
        this.calls.push(`get ${key}`);
        return value(key);
      },
      list: async (prefix) => {
        this.calls.push(`list ${prefix}`);
        return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      },
      createIfAbsent: async (key, bytes) => {
        this.calls.push(`create ${key}`);
        if (this.objects.has(key)) return { fact: 'precondition_failed' };
        this.set(key, bytes);
        return { fact: 'applied' };
      },
      replaceIfMatch: async (key, etag, bytes) => {
        this.calls.push(`replace ${key}`);
        if (this.objects.get(key)?.etag !== etag) return { fact: 'precondition_failed' };
        this.set(key, bytes);
        return { fact: 'applied' };
      },
    };
  }

  /**
   * 撤销清除的原语(6r2):版本桶用 `createIfAbsent` + `remove`,授权桶用 `replaceIfMatch` + `remove`。与发布原语分开
   * (`store()` 仍恰为四个原语,没有删除)。
   */
  purgeStore(): ObjectPurgeStore & ObjectAuthPurgeStore {
    const s = this.store();
    return {
      get: s.get,
      list: s.list,
      createIfAbsent: s.createIfAbsent,
      replaceIfMatch: s.replaceIfMatch,
      remove: async (key) => {
        this.calls.push(`remove ${key}`);
        this.objects.delete(key);
      },
    };
  }

  /** 版本对象与指针 / 分配的写(探针与声明除外的零写断言用)。 */
  writes(): string[] {
    return this.calls.filter((c) => /^(create|replace) /.test(c));
  }
}
