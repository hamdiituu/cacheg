import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const scratchDirectories: string[] = [];

export function scratch(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'cacheg-release-test-'));
  scratchDirectories.push(directory);
  return directory;
}

export function cleanupReleaseScratch(): void {
  for (const directory of scratchDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function script(name: string): string {
  return path.resolve(process.cwd(), 'scripts', name);
}
