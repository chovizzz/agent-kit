// 子进程探针:断网桩是否已在任何业务代码之前生效。argv: <host>
import childProcess from 'node:child_process';
import net from 'node:net';

const host = process.argv[2];
const msg = (f) => {
  try {
    f();
    return 'NO_THROW';
  } catch (e) {
    return String(e instanceof Error ? e.message : e);
  }
};
console.log(
  JSON.stringify({
    'net.connect': msg(() => net.connect(1, host)),
    'child_process.spawn': msg(() => childProcess.spawn('true')),
    fetch: msg(() => fetch('http://' + host + ':1/')),
    preloaded: process.execArgv.some((a) => a.includes('offline-preload')) ? 'yes' : 'no',
  }),
);
