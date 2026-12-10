import type { Question } from './classify.js';

/** 原文的只读视图(路径 -> 文本);装配处从语料目录或冻结快照构造。 */
export type CorpusView = ReadonlyMap<string, string>;

export type BaselineRead = { files: string[]; chars: number };

/**
 * BaselineReader:固定 grep(显示键,大小写不敏感)+ 读命中文件全文。
 * 读入字数 = grep 输出(命中行,含文件名前缀)+ 每个命中文件的全文;同一规则对每题一致,不看答案。
 */
export function baselineRead(corpus: CorpusView, q: Question): BaselineRead {
  const key = q.expect.fact_key?.split('/')[1]?.toLowerCase();
  if (key === undefined || key === '') return { files: [], chars: 0 };
  let chars = 0;
  const files: string[] = [];
  for (const path of [...corpus.keys()].sort()) {
    const text = corpus.get(path) as string;
    const hits = text.split('\n').filter((l) => l.toLowerCase().includes(key));
    if (hits.length === 0) continue;
    files.push(path);
    chars += hits.reduce((n, l) => n + path.length + 1 + l.length + 1, 0) + text.length;
  }
  return { files, chars };
}
