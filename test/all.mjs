// Run every suite in one go:  node test/all.mjs
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const suites = ['smoke.mjs', 'device.mjs', 'entry.mjs', 'console.mjs', 'ux.mjs', 'panel.mjs', 'render.mjs', 'e2e.mjs', 'regression.mjs'];
let failed = 0;

for (const suite of suites) {
  const file = join(HERE, suite);
  process.stdout.write(`\n=== ${suite} ===\n`);
  const result = spawnSync(process.execPath, [file], { stdio: 'inherit', timeout: 180000 });
  if (result.status !== 0) {
    failed++;
    console.error(`${suite} exited with ${result.status}`);
  }
}

console.log(failed === 0 ? '\nALL SUITES PASSED' : `\n${failed} SUITE(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
