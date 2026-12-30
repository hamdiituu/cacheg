import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'assets', 'icons');
const staging = mkdtempSync(join(root, 'assets', '.icon-build-'));
try {
  const tauri = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
  execFileSync(process.execPath, [tauri, 'icon', 'assets/cacheg-icon.svg', '--output', staging], { cwd: root });
  mkdirSync(output, { recursive: true });
  for (const [source, target] of [['128x128.png', 'cacheg-icon.png'], ['icon.icns', 'cacheg-icon.icns'], ['icon.ico', 'cacheg-icon.ico']]) {
    cpSync(join(staging, source), join(output, target));
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}
