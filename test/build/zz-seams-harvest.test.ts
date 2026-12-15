import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { it } from 'vitest';
import { readDir, readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { entrySignatures, entryUses, rawPhaseRefs, seamDecls } from './phase-seams-audit.js';

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) await walk(p, out);
    else if (/\.ts$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

it('harvest', async () => {
  const files = await walk(path.join(REPO_ROOT, 'src'));
  const src = new Map<string, string>();
  for (const f of files)
    src.set(path.relative(REPO_ROOT, f).split(path.sep).join('/'), await readText(f));
  const E = [
    'assembleWorkerStage',
    'assembleWriteAdapters',
    'autoStatusKeys',
    'consumersFor',
    'isAutoLoopEffective',
    'offAutoKeys',
    'productionClearWritePorts',
    'productionWritePorts',
    'resolveWiredGitPath',
    'runAutoFamily',
    'runHint',
  ];
  const I = ['AssembleWorkerDeps', 'AssembleWriteDeps', 'AutoEntryDeps', 'RunHintDeps'];
  const u = entryUses(src, E);
  const lines = [
    '## DECLS',
    ...seamDecls(src),
    '## SIGS',
    ...entrySignatures(src, E, I),
    '## SITES',
    ...u.sites.map((s) => s.key),
    '## ESCAPES',
    ...u.escapes,
    '## RAW',
    ...rawPhaseRefs(src),
  ];
  writeFileSync('/tmp/seams-harvest.txt', lines.join('\n') + '\n');
}, 300_000);
