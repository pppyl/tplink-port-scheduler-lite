import { fork } from 'node:child_process';
import { RESTART_EXIT_CODE } from './serviceControl.js';

// Keep the original terminal / npm process attached. Only an explicit,
// clean restart may launch a replacement. Never run two schedulers at once.
let child;
let stopping = false;

function launch(restarting = false) {
  child = fork(new URL('./service.js', import.meta.url), [], {
    windowsHide: true,
    env: restarting ? { ...process.env, AUTO_OPEN: '0' } : process.env,
  });
  child.on('error', (error) => {
    console.error('[Server] 无法启动控制台服务', error.message);
    process.exitCode = 1;
  });
  child.once('exit', (code) => {
    if (!stopping && code === RESTART_EXIT_CODE) launch(true);
    else process.exitCode = stopping ? 0 : (code ?? 1);
  });
}

function stop() {
  stopping = true;
  if (child.connected) child.send('shutdown', () => {});
}

launch();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
