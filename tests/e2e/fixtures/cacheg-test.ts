import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base } from '@playwright/test';
import { launchTauri } from '../helpers/tauri-app.js';

type App = Awaited<ReturnType<typeof launchTauri>>;
interface CacheGTest {
  directory: string;
  onCleanup(cleanup: () => Promise<void>): void;
  launch(options?: { feed?: string }): Promise<App>;
  relaunch(): Promise<App>;
  close(): Promise<void>;
}

export const test = base.extend<{ cacheg: CacheGTest }>({
  cacheg: [async ({ browser }, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'cacheg-e2e-'));
    const cleanups: Array<() => Promise<void>> = [];
    let app: App | undefined;
    let feed: string | undefined;
    const close = async () => {
      const previous = app;
      app = undefined;
      await previous?.close();
    };
    const launch = async (options: { feed?: string } = {}) => {
      if (app) throw new Error('Use relaunch() to restart the test app.');
      feed = options.feed;
      app = await launchTauri(browser, directory, feed);
      await app.page.getByRole('navigation', { name: 'Explorer' }).waitFor();
      return app;
    };
    const teardown = async () => {
      const results = await Promise.allSettled([close(), ...cleanups.map((cleanup) => cleanup())]);
      await rm(directory, { recursive: true, force: true });
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    };
    try {
      await use({ directory, onCleanup: (cleanup) => cleanups.push(cleanup), launch, close, relaunch: async () => { await close(); return launch({ feed }); } });
    } finally {
      await teardown();
    }
  }, { timeout: 15_000 }],
});

export { expect } from '@playwright/test';
