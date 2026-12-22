/** `local` 后端的组装:本地发布目标 + 发布编排。 */
import type { FsPort } from '../ports/fs.js';
import { createLocalPublishTarget } from './local-target.js';
import type { LocalTargetDeps } from './local-target.js';
import { createTargetPublisher } from './orchestrate.js';
import { inspectStore } from './recover.js';
import type { Inspector, PublishBudget, Publisher, StoreEnv } from './types.js';

export type PublisherDeps = LocalTargetDeps & { budget: PublishBudget };

export function createInspector(d: StoreEnv & { fs: FsPort; root: string }): Inspector {
  return { inspect: () => inspectStore(d) };
}

export function createPublisher(d: PublisherDeps): Publisher {
  return createTargetPublisher({
    fs: d.fs,
    budget: d.budget,
    target: createLocalPublishTarget(d),
  });
}
