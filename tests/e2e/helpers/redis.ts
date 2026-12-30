import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';

export async function startRedis() {
  const executable = process.env.CACHEG_REDIS_SERVER || 'redis-server';
  try {
    execFileSync(executable, ['--version'], { stdio: 'ignore' });
  } catch (error) {
    if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') {
      test.skip(true, 'redis-server was not found');
    }
    throw error;
  }
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  const directory = await mkdtemp(join(tmpdir(), 'cacheg-e2e-redis-'));
  const server = spawn(executable, [
    '--bind', '127.0.0.1', '--protected-mode', 'yes', '--port', String(port),
    '--dir', directory, '--save', '', '--appendonly', 'no', '--daemonize', 'no',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise<void>((resolve) => server.once('close', () => resolve()));
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('redis-server did not become ready')), 5_000);
    const output = (chunk: Buffer) => {
      if (chunk.toString().includes('Ready to accept connections')) {
        clearTimeout(timer);
        resolve();
      }
    };
    server.stdout.on('data', output);
    server.stderr.on('data', output);
    server.once('error', (error) => { clearTimeout(timer); reject(error); });
    server.once('exit', (code) => { clearTimeout(timer); reject(new Error(`redis-server exited with ${code}`)); });
  });
  const stop = async () => {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM');
      await Promise.race([closed, delay(2_000)]);
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    }
    await closed;
  };

  try {
    await ready;
    const lsof = execFileSync('lsof', ['-nP', '-a', '-p', String(server.pid), '-i', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
    expect(lsof.split('\n').filter((line) => line.startsWith('n'))).toEqual([`n127.0.0.1:${port}`]);
    return { port, stop, close };
  } catch (error) {
    await close();
    throw error;
  }

  async function close() {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function seedRedis(port: number, commands: Array<Array<string | Buffer>>): Promise<void> {
  const chunks = commands.flatMap((command) => [
    Buffer.from(`*${command.length}\r\n`),
    ...command.flatMap((arg) => {
      const bytes = Buffer.from(arg);
      return [Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from('\r\n')];
    }),
  ]);
  const socket = connect({ host: '127.0.0.1', port });
  try {
    await new Promise<void>((resolve, reject) => {
      let pending = '';
      let replies = 0;
      socket.setTimeout(5000, () => reject(new Error('Redis seed timed out')));
      socket.on('error', reject);
      socket.on('data', (data) => {
        pending += data.toString('ascii');
        const lines = pending.split('\r\n');
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('+OK') && !line.startsWith(':')) {
            reject(new Error('Unexpected Redis fixture reply'));
            return;
          }
          if (++replies === commands.length) resolve();
        }
      });
      socket.once('connect', () => socket.write(Buffer.concat(chunks)));
    });
  } finally {
    socket.destroy();
  }
}
