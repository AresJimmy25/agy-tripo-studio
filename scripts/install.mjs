import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const PLUGINS_DIR = join(homedir(), '.gemini', 'config', 'plugins');
const TARGET_PATH = join(PLUGINS_DIR, 'tripo-studio');

console.log('1/2 Building Tripo Studio (server + single-file MCP App UI)...');
execSync('npm run build', { cwd: REPO_ROOT, stdio: 'inherit' });

mkdirSync(PLUGINS_DIR, { recursive: true });

if (resolve(REPO_ROOT) === resolve(TARGET_PATH)) {
  console.log(`2/2 Already located inside Antigravity plugin root: ${TARGET_PATH}`);
} else {
  if (existsSync(TARGET_PATH)) {
    const st = lstatSync(TARGET_PATH);
    if (st.isSymbolicLink()) {
      const current = readlinkSync(TARGET_PATH);
      if (resolve(current) !== resolve(REPO_ROOT)) {
        unlinkSync(TARGET_PATH);
        symlinkSync(REPO_ROOT, TARGET_PATH, 'dir');
      }
      console.log(`2/2 Linked Antigravity plugin: ${TARGET_PATH} -> ${REPO_ROOT}`);
    } else {
      console.log(`2/2 Existing directory found at ${TARGET_PATH}; skipped overwrite.`);
    }
  } else {
    symlinkSync(REPO_ROOT, TARGET_PATH, 'dir');
    console.log(`2/2 Linked Antigravity plugin: ${TARGET_PATH} -> ${REPO_ROOT}`);
  }
}

console.log('\nDone! Open Google Antigravity and click "Tripo Studio" in the left sidebar (or refresh MCP Servers).');
