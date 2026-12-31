import type { ValuePage, ValueRequest } from '../../../shared/domain/index.js';
import { orderedControl } from './key-listing.js';

const controls = new Map<string, Promise<void>>();
const rowsPerLoad = 256;
const pagesPerLoad = 8;

export function startValueRead(
  id: string,
  request: ValueRequest,
  onPage: (page: ValuePage) => void,
  onError: (error: unknown) => void,
  onLoading: (loading: boolean) => void,
) {
  const api = window.cacheg.keys;
  const token = crypto.randomUUID();
  let current = true;
  let pending = false;
  let more = true;
  const registered = orderedControl(controls, id, () => current ? api.startValue(id, token, request) : Promise.resolve());

  return {
    token,
    async next() {
      if (!current || pending || !more) return;
      pending = true;
      onLoading(true);
      try {
        await registered;
        let loaded = 0;
        for (let index = 0; current && more && loaded < rowsPerLoad && index < pagesPerLoad; index++) {
          const page = await api.nextValue(id, token);
          if (!current) return;
          loaded += page.rows.length;
          more = page.hasMore;
          onPage(page);
        }
      } catch (error) {
        more = false;
        if (current) onError(error);
      } finally {
        pending = false;
        if (current) onLoading(false);
      }
    },
    stop() {
      if (!current) return;
      current = false;
      void orderedControl(controls, id, () => api.stopValue(id, token)).catch(() => {});
    },
  };
}
