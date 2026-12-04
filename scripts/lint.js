import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_DIRS = ['backend', 'browser-engine', 'config', 'database', 'frontend/js', 'scripts'];

function collectJsFiles(dir) {
  const fullDir = path.join(ROOT, dir);
  if (!fs.existsSync(fullDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const full = path.join(fullDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(path.relative(ROOT, full)));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(full);
    }
  }
  return results;
}

const files = TARGET_DIRS.flatMap(collectJsFiles);
for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

const requiredFiles = [
  'frontend/index.html',
  'frontend/css/styles.css',
  'database/schema.sql',
  'Dockerfile',
  'docker-compose.yml'
];
for (const rel of requiredFiles) {
  if (!fs.existsSync(path.join(ROOT, rel))) {
    throw new Error(`Missing required file: ${rel}`);
  }
}

console.log(`Lint passed for ${files.length} JS modules and ${requiredFiles.length} core assets.`);
