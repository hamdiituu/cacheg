import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { KEY_PREVIEW_BATCH, type KeyScope } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import type { KeyEntry } from './key-names.js';
import { KeyPreviewCache, type FieldColumn } from './key-previews.js';

export function useKeyPreviews({
  id, scope, entries, visible, active, sweep, foreground, selected, refreshed,
}: {
  id: string; scope: KeyScope; entries: KeyEntry[]; visible: KeyEntry[]; active: boolean; sweep: boolean;
  foreground: RefObject<number>; selected: readonly FieldColumn[]; refreshed?: { entry: KeyEntry };
}) {
  const [cache] = useState(() => new KeyPreviewCache());
  const [paused, setPaused] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [, publish] = useState(0);
  const [settled, settle] = useState(0);
  const run = useRef<AbortController | null>(null);
  const flight = useRef<Promise<unknown> | null>(null);
  const invalidated = useRef(new Set<string>());
  const inFlight = useRef(new Set<string>());
  const refresh = useRef(new Set<string>());
  const readCurrent = useEffectEvent(() => ({ entries, visible, sweep, selected }));
  const update = () => publish((value) => value + 1);
  const commit = () => settle((value) => value + 1);

  useLayoutEffect(() => {
    if (!refreshed) return;
    const { binary } = refreshed.entry;
    if (cache.records.has(binary) || inFlight.current.has(binary)) refresh.current.add(binary);
    if (inFlight.current.has(binary)) invalidated.current.add(binary);
    cache.delete(binary);
    publish((value) => value + 1);
    settle((value) => value + 1);
  }, [cache, refreshed]);

  const start = useEffectEvent(async (onlyRefresh: boolean) => {
    const controller = new AbortController();
    const channel = new MessageChannel();
    run.current = controller;
    let page: KeyEntry[] | undefined;
    let offset = 0;
    let published = performance.now();
    try {
      for (;;) {
        if (flight.current) await flight.current.catch(() => undefined);
        else await new Promise<void>((done) => {
          channel.port1.onmessage = () => done();
          channel.port2.postMessage(null);
        });
        if (controller.signal.aborted) return;
        const current = readCurrent();
        if (page !== current.entries) {
          offset = 0;
          page = current.entries;
        }
        const batch = new Set<string>();
        for (const name of refresh.current) {
          if (current.entries.some((entry) => entry.binary === name)) batch.add(name);
          else refresh.current.delete(name);
          if (batch.size >= KEY_PREVIEW_BATCH) break;
        }
        if (!onlyRefresh) {
          for (const entry of current.visible) {
            if (batch.size >= KEY_PREVIEW_BATCH) break;
            if (!cache.records.has(entry.binary)) batch.add(entry.binary);
          }
          if (current.sweep) {
            while (offset < current.entries.length && batch.size < KEY_PREVIEW_BATCH) {
              const entry = current.entries[offset++]!;
              if (!cache.records.has(entry.binary)) batch.add(entry.binary);
            }
          }
        }
        if (!batch.size) break;
        // Keep key opens and visible metadata ahead of the next background batch.
        while (foreground.current > 0 && !controller.signal.aborted) {
          await new Promise<void>((done) => window.setTimeout(done, 8));
        }
        if (controller.signal.aborted) return;
        setRunning(true);
        const keys = [...batch];
        inFlight.current = batch;
        const request = window.cacheg.keys.preview(id, scope, keys.map((key) => btoa(key)));
        flight.current = request;
        try {
          const result = await request;
          if (controller.signal.aborted) return;
          if (result.length !== keys.length) throw new Error('Incomplete key preview reply.');
          const columns = readCurrent().selected;
          for (let index = 0; index < keys.length; index++) {
            const key = keys[index]!;
            if (!invalidated.current.has(key)) {
              cache.add(key, result[index]!, columns);
              refresh.current.delete(key);
            }
          }
        } finally {
          invalidated.current.clear();
          inFlight.current.clear();
          flight.current = null;
        }
        if (performance.now() - published >= 80) {
          update();
          published = performance.now();
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(errorMessage(cause));
        setPaused(true);
      }
    } finally {
      channel.port1.close();
      channel.port2.close();
      if (run.current === controller) {
        run.current = null;
        setRunning(false);
        update();
        commit();
      }
    }
  });

  useEffect(() => () => {
    run.current?.abort();
    run.current = null;
  }, [active, paused, sweep]);

  useEffect(() => {
    if (active && (!paused || refresh.current.size > 0) && !run.current) void start(paused);
    else if (!run.current) setRunning(false);
  }, [active, entries, paused, refreshed, sweep, visible]);

  function stop() {
    run.current?.abort();
    run.current = null;
    refresh.current.clear();
    setPaused(true);
    setRunning(false);
    update();
    commit();
  }

  return { cache, settled, paused, running, error, stop, resume: () => { setError(''); setPaused(false); } };
}
