import type { CacheGDesktopApi } from '../shared/ipc/index.js';

declare global {
  interface Window { cacheg: CacheGDesktopApi }
}
