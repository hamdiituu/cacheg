import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';

export async function startMemcached() {
  const local = 'src-tauri/.server/memcached-src/memcached';
  const executable = process.env.CACHEG_MEMCACHED || (existsSync(local) ? local : 'memcached');
  try {
    execFileSync(executable, ['-h'], { stdio: 'ignore' });
  } catch (error) {
    if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') {
      test.skip(true, 'memcached was not found');
    }
    throw error;
  }

  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  const server = spawn(executable, [
    '-l', address.address, '-U', '0', '-p', String(address.port), '-m', '256', '-t', '2',
    '-o', 'hashpower=20,lru_crawler_sleep=1000',
  ], { stdio: 'ignore' });
  let launchError: Error | undefined;
  server.on('error', (error) => { launchError = error; });
  const closed = new Promise<void>((resolve) => server.once('close', () => resolve()));

  async function close() {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM');
      await Promise.race([closed, delay(2000)]);
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    }
    await closed;
  }

  try {
    await expect.poll(() => {
      if (launchError) throw launchError;
      try {
        const listeners = execFileSync('lsof', ['-nP', '-a', '-p', String(server.pid), '-i', '-Fn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        return listeners.split('\n').filter((line) => line.startsWith('n'));
      } catch {
        return [];
      }
    }).toEqual([`n127.0.0.1:${address.port}`]);
    return { endpoint: address, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function memcachedCommand(port: number, commands: string, end: RegExp) {
  const socket = connect({ host: '127.0.0.1', port });
  try {
    return await new Promise<string>((resolve, reject) => {
      let pending = '';
      socket.setTimeout(5000, () => reject(new Error('Memcached command timed out')));
      socket.once('error', reject);
      socket.once('end', () => reject(new Error('Memcached closed before replying')));
      socket.once('connect', () => socket.write(commands));
      socket.on('data', (data) => {
        pending += data.toString('ascii');
        if (end.test(pending)) resolve(pending);
      });
    });
  } finally {
    socket.destroy();
  }
}
