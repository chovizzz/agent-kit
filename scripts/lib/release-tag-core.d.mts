type MaybePromise<T> = T | Promise<T>;

/** 全量验收记录(W10b 的取数口须返回此形状;本脚本只校验不信任) */
export interface AcceptanceRecord {
  /** 完整 40 位小写提交 sha,必须等于待打 sha */
  sha: string;
  /** 只认 'PASS' */
  result: string;
  /** 只认 'full'(全量作业,不是窄作业) */
  scope: string;
  /** 作业标识,非空白字符串 */
  job: string;
}

export interface GateResult {
  stage: 'passed' | 'dirty' | 'sha_mismatch' | 'build_failed' | 'gate_red';
  /** worktree 里实际检出的 HEAD */
  headSha: string;
  detail?: string;
}

export interface ReleaseTagPorts {
  git: {
    /** 40 位小写完整 sha 或 undefined(缩写 / tag 对象 / 不存在都不是) */
    resolveCommit(rev: string): MaybePromise<string | undefined>;
    /** true / false 是已确认的答案;读失败必须抛 */
    isAncestorOfMain(sha: string): MaybePromise<boolean>;
    /** true / false 是已确认的答案(本地与远端都核过);读失败必须抛 */
    tagExists(tag: string): MaybePromise<boolean>;
    /** 返回本次所建 ref 的对象 id */
    createTag(tag: string, sha: string): MaybePromise<string>;
    /** 推本次创建的 tag 对象(按对象 id,不重新解析 ref) */
    pushTag(tag: string, objectId: string): MaybePromise<void>;
    /** 只在 ref 仍指向 objectId 时删除 */
    deleteLocalTag(tag: string, objectId: string): MaybePromise<void>;
  };
  worktree: {
    /** 返回新建的隔离 worktree 目录;失败时自行回收部分产物并抛 */
    add(sha: string): MaybePromise<string>;
    /** 清理失败必须抛 */
    remove(dir: string): MaybePromise<void>;
  };
  gate: {
    run(input: { dir: string; tag: string; sha: string }): MaybePromise<GateResult>;
  };
  acceptance?: {
    fetchAcceptance(sha: string): MaybePromise<AcceptanceRecord | null>;
  };
}

export interface ReleaseTagResult {
  ok: boolean;
  /** ok=false 时的稳定码(TAG_*) */
  code?: string;
  message?: string;
  tagged: boolean;
  pushed: boolean;
  warnings: string[];
}

/** 稳定码全集 */
export const TAG_CODES: readonly string[];
/** 编排打 tag 前的全部核对;核对类拒绝(创建之前)不触达 createTag / pushTag / deleteLocalTag,创建之后的失败另有稳定码。永不抛 */
export function releaseTag(input: {
  tag: unknown;
  sha: unknown;
  dryRun?: boolean;
  ports: unknown;
}): Promise<ReleaseTagResult>;
