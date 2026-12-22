import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readDir, readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { clausePhaseMap, clauseTags } from './r21-w0-doc.js';
import { realClauseRefs, uncoveredClauses } from './r21-clause-coverage.test.js';

async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) out.push(...(await files(p)));
    else if (e.isFile && /\.test\.(ts|mts|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
describe('tmp', () => {
  it('S5 uncovered list', { timeout: 300_000 }, async () => {
    const covered = new Set<string>();
    for (const f of await files(path.join(REPO_ROOT, 'test'))) {
      if (f.endsWith('r21-clause-coverage.test.ts')) continue;
      for (const id of realClauseRefs(await readText(f))) covered.add(id);
    }
    const tags = clauseTags();
    const map = clausePhaseMap();
    const u1 = uncoveredClauses(1, covered, tags, map).map((i) => `${i}@${map.get(i) ?? tags.get(i)}`);
    const u2 = uncoveredClauses(2, covered, tags, map).map((i) => `${i}@${map.get(i) ?? tags.get(i)}`);
    console.log('S5-UNCOVERED-P1 count=' + u1.length + ' ' + JSON.stringify(u1));
    console.log('S5-UNCOVERED-P2 count=' + u2.length + ' ' + JSON.stringify(u2));
    expect(true).toBe(true);
  });
});
