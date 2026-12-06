'use client';

import { useEffect, useState } from 'react';

const POLL_MS = 3000;

export function createRequestQueue() {
  let tail = Promise.resolve();
  return function enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = tail.then(action);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

type Snapshot<T> = { key: string; revision: number; data?: T; error?: string };

export function usePollingResource<T>(
  key: string | null,
  revision: number,
  load: (key: string, signal: AbortSignal) => Promise<T>,
  enqueue: ReturnType<typeof createRequestQueue>,
) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>();

  useEffect(() => {
    if (key === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;

    async function poll(resourceKey: string) {
      try {
        const data = await enqueue(() => {
          signal.throwIfAborted();
          return load(resourceKey, signal);
        });
        if (!signal.aborted) setSnapshot({ key: resourceKey, revision, data });
      } catch (error) {
        if (!signal.aborted) {
          setSnapshot((previous) => ({
            key: resourceKey,
            revision,
            data: previous?.key === resourceKey ? previous.data : undefined,
            error: error instanceof Error ? error.message : 'Could not load events.',
          }));
        }
      } finally {
        if (!signal.aborted) timer = setTimeout(() => void poll(resourceKey), POLL_MS);
      }
    }

    void poll(key);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, revision, load, enqueue]);

  const current = snapshot?.key === key ? snapshot : undefined;
  return {
    data: current?.data,
    error: current?.error,
    refreshing: current?.revision !== revision,
  };
}
