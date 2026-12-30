import { afterEach, expect, it, vi } from 'vitest';
import type { KeyPage, KeySearch } from '../../../src/shared/domain/index.js';
import { startListing } from '../../../src/renderer/components/Keys/key-listing.js';

const search: KeySearch = { scope: { kind: 'redis', database: 0 }, pattern: '', keyType: null };
const result: KeyPage = { keys: [{ bytes: btoa('key') }], hasMore: false, capped: false, keyLimit: 100_000, byteLimit: 16_777_216 };

afterEach(() => vi.unstubAllGlobals());

it('discards an in-flight page after Stop and releases its listing', async () => {
  let release: (page: KeyPage) => void = () => {};
  const next = vi.fn(() => new Promise<KeyPage>((resolve) => { release = resolve; }));
  const start = vi.fn().mockResolvedValue(undefined);
  const stop = vi.fn().mockResolvedValue(undefined);
  const onPage = vi.fn();
  vi.stubGlobal('window', { cacheg: { keys: { start, next, stop } } });

  const listing = startListing('id', search, onPage, vi.fn(), vi.fn());
  const first = listing.next();
  await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
  listing.stop();
  release(result);
  await first;
  await vi.waitFor(() => expect(stop).toHaveBeenCalledWith('id', start.mock.calls[0]?.[1]));
  expect(onPage).not.toHaveBeenCalled();
});

it('registers the replacement search after a pending registration and stop', async () => {
  let release: () => void = () => {};
  const events: string[] = [];
  const start = vi.fn(async (_id: string, _requestId: string, query: KeySearch) => {
    events.push('start ' + query.pattern);
    if (!query.pattern) await new Promise<void>((resolve) => { release = resolve; });
  });
  const stop = vi.fn(async () => { events.push('stop'); });
  const next = vi.fn().mockResolvedValue(result);
  const onPage = vi.fn();
  vi.stubGlobal('window', { cacheg: { keys: { start, stop, next } } });

  const old = startListing('same', search, onPage, vi.fn(), vi.fn());
  const waiting = old.next();
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  old.stop();
  const replacement = startListing('same', { ...search, pattern: 'new' }, onPage, vi.fn(), vi.fn());
  const loaded = replacement.next();
  release();
  await Promise.all([waiting, loaded]);
  expect(events).toEqual(['start ', 'stop', 'start new']);
  expect(onPage).toHaveBeenCalledExactlyOnceWith(result);
});

it('keeps publishing sparse pages, pauses after about 2,000 new keys and resumes to completion', async () => {
  const page = (count: number, hasMore = true) => ({ ...result, keys: Array(count).fill(result.keys[0]), hasMore });
  const next = vi.fn()
    .mockResolvedValueOnce(page(1)).mockResolvedValueOnce(page(0))
    .mockResolvedValueOnce(page(950)).mockResolvedValueOnce(page(1090))
    .mockResolvedValueOnce(page(7, false));
  const onPage = vi.fn();
  const loading = vi.fn();
  vi.stubGlobal('window', { cacheg: { keys: { start: async () => {}, next, stop: async () => {} } } });
  const listing = startListing('page-size', search, onPage, vi.fn(), loading);
  await listing.next();
  expect(onPage.mock.calls.map(([page]) => page.keys.length)).toEqual([1, 0, 950, 1090]);
  expect(loading.mock.calls).toEqual([[true], [false]]);
  await listing.next();
  await listing.next();
  expect(next).toHaveBeenCalledTimes(5);
  expect(onPage).toHaveBeenLastCalledWith(page(7, false));
});
