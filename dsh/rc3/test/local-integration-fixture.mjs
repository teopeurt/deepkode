// Disposable fixture launcher for the local-directory integration harness.
// The harness creates the temporary auth credential, state, workspaces and loopback SSE provider,
// then removes all of it on exit. This entry point only validates the phase and launches that harness.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const phases = new Set(['gateway', 'tasks', 'memory', 'all']);
let phase = 'all';
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--phase') {
    phase = process.argv[++i] ?? '';
  } else {
    throw new Error(`unknown fixture argument: ${process.argv[i]}`);
  }
}
if (!phases.has(phase)) {
  console.error('Usage: node dsh/rc3/test/local-integration-fixture.mjs [--phase gateway|tasks|memory|all]');
  process.exit(2);
}

const harness = resolve(import.meta.dirname, '..', 'integration-local.mjs');
const child = spawn(process.execPath, [harness, '--phase', phase], {
  stdio: 'inherit',
  env: process.env,
});
child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`local fixture harness ended on ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
