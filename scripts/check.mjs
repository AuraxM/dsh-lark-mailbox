import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const files = ['index.js', 'scripts/check.mjs', 'scripts/validate.mjs'];
for (const directory of ['lib', 'test']) {
  for (const name of readdirSync(path.join(root, directory))) {
    if (name.endsWith('.js')) files.push(path.join(directory, name));
  }
}
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'inherit', shell: false });
  if (result.status !== 0) process.exit(result.status || 1);
}
console.log(`node --check passed for ${files.length} JavaScript files`);
