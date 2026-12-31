import type { KeyPage, KeySearch } from '../../../shared/domain/index.js';

/** Order registration and cancellation even if a tab is closed while IPC is starting. */
const keysPerLoad = 2_000;
const operations = new Map<string, Promise<void>>();

export function orderedControl(operations: Map<string, Promise<void>>, id: string, action: () => Promise<void>): Promise<void> {
  const next = (operations.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
  operations.set(id, next);
  const release = () => { if (operations.get(id) === next) operations.delete(id); };
  void next.then(release, release);
  return next;
}

export function startListing(
  id: string, search: KeySearch, onPage: (page: KeyPage) => void, onError: (error: unknown) => void,
  onLoading: (loading: boolean) => void,
) {
  const requestId = crypto.randomUUID();
  const api = window.cacheg.keys;
  let current = true;
  let pending = false;
  let more = true;
  const registered = orderedControl(operations, id, () => current ? api.start(id, requestId, search) : Promise.resolve());

  async function next() {
    if (!current || pending || !more) return;
    pending = true;
    onLoading(true);
    try {
      await registered;
      let loaded = 0;
      while (current && more && loaded < keysPerLoad) {
        const page = await api.next(id, requestId);
        if (!current) return;
        more = page.hasMore;
        loaded += page.keys.length;
        onPage(page);
      }
    } catch (error) {
      more = false;
      if (current) onError(error);
    } finally {
      pending = false;
      if (current) onLoading(false);
    }
  }

  return {
    next,
    stop() {
      if (!current) return;
      current = false;
      void orderedControl(operations, id, () => api.stop(id, requestId)).catch(() => {});
    },
  };
}
