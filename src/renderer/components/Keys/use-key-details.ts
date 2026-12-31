import { useEffect, useEffectEvent, useReducer, useRef, useState, type RefObject } from 'react';
import type { KeyMetadata, KeyScope } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { observeKeyMetadata } from '../../stores/key-listings.js';
import type { KeyEntry } from './key-names.js';

const batchSize = 32;
const sizeBatchSize = 16;

export function useKeyDetails(
  id: string, scope: KeyScope, entries: KeyEntry[], active: boolean, requirement: 0 | 1 | 2, foreground: RefObject<number>, onSettled: () => void,
) {
  const cache = useRef(new Map<string, KeyMetadata>()).current;
  const sizes = useRef(new Set<string>()).current;
  const reading = useRef(false);
  const run = useRef<AbortController | null>(null);
  const [revision, refresh] = useReducer((old: number) => old + 1, 0);
  const [running, setRunning] = useState(false);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState('');
  const currentEntries = useEffectEvent(() => entries);
  const settle = useEffectEvent(onSettled);

  function accept(batch: KeyEntry[], result: KeyMetadata[], withSize: boolean) {
    batch.forEach((entry, index) => {
      const metadata = result[index];
      if (!metadata) throw new Error('Incomplete key metadata reply.');
      const previous = cache.get(entry.binary);
      cache.set(entry.binary, !withSize && metadata.exists && previous ? { ...metadata, size: previous.size } : metadata);
      if (withSize || !metadata.exists) sizes.add(entry.binary);
    });
  }

  const start = useEffectEvent(async () => {
    const controller = new AbortController();
    const withSize = requirement === 2;
    const batchLimit = withSize ? sizeBatchSize : batchSize;
    const completed = withSize ? sizes : cache;
    if (completed.size === entries.length) return;
    run.current = controller;
    setRunning(true);
    let published = performance.now();
    const channel = new MessageChannel();
    try {
      let offset = 0;
      while (!controller.signal.aborted) {
        if (reading.current || foreground.current > 0) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 4));
          continue;
        }
        // Let input, foreground reads and rendering run between IPC calls.
        // A timer between every batch can be clamped even when idle.
        await new Promise<void>((resolve) => {
          channel.port1.onmessage = () => resolve();
          channel.port2.postMessage(null);
        });
        if (controller.signal.aborted) return;
        if (foreground.current > 0) continue;
        const loaded = currentEntries();
        const batch: KeyEntry[] = [];
        while (offset < loaded.length && batch.length < batchLimit) {
          const entry = loaded[offset++]!;
          if (!completed.has(entry.binary)) batch.push(entry);
        }
        if (!batch.length) break;
        reading.current = true;
        const result = await window.cacheg.keys.inspect(id, scope, batch.map((entry) => btoa(entry.binary)), withSize)
          .finally(() => { reading.current = false; });
        if (controller.signal.aborted) return;
        accept(batch, result, withSize);
        if (performance.now() - published >= 80) {
          refresh();
          published = performance.now();
        }
      }
    } catch (caught) {
      if (!controller.signal.aborted) {
        setError(errorMessage(caught));
        setPaused(true);
      }
    } finally {
      channel.port1.close();
      channel.port2.close();
      if (run.current === controller) {
        run.current = null;
        refresh();
        setRunning(false);
        settle();
      }
    }
  });

  useEffect(() => () => {
    run.current?.abort();
    run.current = null;
  }, [active, requirement]);

  useEffect(() => {
    if (active && requirement && !paused && !run.current) void start();
    else if (!run.current) setRunning(false);
  }, [active, entries, paused, requirement]);

  function stop() {
    run.current?.abort();
    run.current = null;
    setRunning(false);
    setPaused(true);
    refresh();
    onSettled();
  }

  function resume() {
    setPaused(false);
    setError('');
  }

  function acceptVisible(batch: KeyEntry[], result: KeyMetadata[]) {
    const completed = requirement === 2 ? sizes : cache;
    const pendingBefore = entries.length - completed.size;
    accept(batch, result, true);
    batch.forEach((entry, index) => observeKeyMetadata(id, scope, entry, result[index]!));
    refresh();
    if (requirement && pendingBefore > 0 && completed.size === entries.length && !run.current) {
      setError('');
      onSettled();
    }
  }

  return {
    cache, sizes, revision, acceptVisible, running, error, stop, resume,
    pending: requirement === 2 ? entries.length - sizes.size : requirement === 1 ? entries.length - cache.size : 0,
  };
}
