import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import type { Browser, Page } from '@playwright/test';
import { redactForLog } from '../../../src/shared/redaction/index.js';

const FRONTEND = resolve('src-tauri/gen/frontend');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ttf': 'font/ttf',
};

/** Runs before the bundled interface, providing the smallest Tauri bridge it uses. */
function installBridge() {
  type Handler = (event: unknown) => void;
  const page = window as unknown as Record<string, unknown> & {
    backendCall(channel: string, payload: unknown): Promise<unknown>;
    closeWindow(): Promise<void>;
  };
  const callbacks = new Map<number, Handler>();
  const listeners = new Map<number, { event: string; handler: number }>();
  let next = 1;
  page.deliverEvent = (event: string, payload: unknown) => {
    for (const [id, listener] of listeners) {
      if (listener.event === event) callbacks.get(listener.handler)?.({ event, id, payload });
    }
  };
  page.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (_event: string, id: number) => {
      const listener = listeners.get(id);
      if (listener) callbacks.delete(listener.handler);
      listeners.delete(id);
    },
  };
  page.__TAURI_INTERNALS__ = {
    transformCallback(handler: Handler) {
      callbacks.set(next, handler);
      return next++;
    },
    async invoke(command: string, args: Record<string, unknown>) {
      switch (command) {
        case 'ipc': return page.backendCall(args.channel as string, args.payload);
        case 'close_window': return page.closeWindow();
        case 'show_window': return undefined;
        case 'confirm': return window.confirm(args.message as string);
        case 'plugin:event|listen':
          listeners.set(next, { event: args.event as string, handler: args.handler as number });
          return next++;
        case 'plugin:event|unlisten': return undefined;
        default: throw new Error(`Unexpected Tauri command: ${command}`);
      }
    },
  };
}

export async function launchTauri(browser: Browser, directory: string, feed?: string) {
  const executable = process.env.CACHEG_DESKTOP_IPC ?? resolve(
    `src-tauri/target/debug/examples/desktop-ipc${process.platform === 'win32' ? '.exe' : ''}`,
  );
  const [config] = await Promise.all([
    readFile('src-tauri/tauri.conf.json', 'utf8').then(JSON.parse),
    readFile(resolve(FRONTEND, 'index.html')),
  ]);
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const file = resolve(FRONTEND, `.${path === '/' ? '/index.html' : path}`);
    const body = file.startsWith(FRONTEND + sep) ? await readFile(file).catch(() => null) : null;
    response.writeHead(body ? 200 : 404, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'content-security-policy': config.app.security.csp,
    });
    response.end(body);
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });

  const backend = spawn(executable, {
    env: { ...process.env, CACHEG_E2E_USER_DATA: directory, CACHEG_E2E_FEED_URL: feed ?? '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let requests = 0;
  const started = new Promise<void>((done, reject) => { backend.once('spawn', done); backend.once('error', reject); });
  const exited = new Promise<void>((done) => {
    backend.once('close', () => {
      for (const request of pending.values()) request.reject(new Error('The desktop IPC process exited.'));
      pending.clear();
      done();
    });
  });
  backend.stdin.on('error', () => {});
  createInterface({ input: backend.stderr }).on('line', (line) => {
    process.stderr.write(`${redactForLog(line)}
`);
  });
  let page: Page | undefined;
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } }).catch(async (error) => {
    backend.kill();
    server.close();
    await exited;
    throw error;
  });
  async function dispose() {
    await context.close();
    server.close();
    backend.stdin.end();
    const timeout = setTimeout(() => backend.kill(), 3_000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
  try {
    await started;
    page = await context.newPage();
    const deliver = ({ event, payload }: { event: string; payload: unknown }) =>
      (window as unknown as { deliverEvent?(event: string, payload: unknown): void }).deliverEvent?.(event, payload);
    createInterface({ input: backend.stdout }).on('line', (line) => {
      const message = JSON.parse(line);
      if (message.event) void page?.evaluate(deliver, message).catch(() => undefined);
      else {
        pending.get(message.id)?.resolve(message.result);
        pending.delete(message.id);
      }
    });
    await page.exposeFunction('backendCall', (channel: string, payload: unknown) => new Promise((resolve, reject) => {
      const id = requests++;
      pending.set(id, { resolve, reject });
      backend.stdin.write(`${JSON.stringify({ id, channel, payload })}\n`);
    }));
    let finishClose!: () => void;
    const closed = new Promise<void>((resolve) => { finishClose = resolve; });
    await page.exposeFunction('closeWindow', finishClose);
    await page.addInitScript(installBridge);
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    return {
      page,
      async close() {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          const ask = page!.evaluate(deliver, { event: 'cacheg:event:window-closing', payload: null });
          await Promise.race([
            ask.then(() => closed),
            new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Close handshake timed out')), 5_000); }),
          ]);
        } finally {
          clearTimeout(deadline);
          await dispose();
        }
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
