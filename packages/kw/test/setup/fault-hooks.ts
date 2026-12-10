import { afterEach } from 'vitest';
import { assertNoPendingHookErrors } from '../helpers/fault-fs.js';

/** KW1h #13:FaultFs 的 before 钩子抛过错的用例一律判红(业务代码的 catch / finally 吞不掉这条检查)。 */
afterEach(() => {
  assertNoPendingHookErrors();
});
