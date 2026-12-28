// SPDX-License-Identifier: GPL-3.0-or-later

/** How many requests to sources the app has open at once: searches and series reads together. */
export const MAX_SOURCE_REQUESTS = 3;

interface Waiting {
  key: string;
  start: () => void;
}

/**
 * Runs tasks at most `max` at a time, and one at a time per key (a source), in the order they
 * were asked for. A task whose signal ends while it waits never runs.
 */
export function createLimiter(max: number) {
  const active = new Set<string>();
  const waiting: Waiting[] = [];
  const next = () => {
    for (let i = 0; i < waiting.length && active.size < max; ) {
      const task = waiting[i] as Waiting;
      if (active.has(task.key)) i++;
      else {
        waiting.splice(i, 1);
        task.start();
      }
    }
  };
  return function run<T>(key: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const stopped = () => new DOMException("Stopped", "AbortError");
      if (signal.aborted) return reject(stopped());
      const entry: Waiting = {
        key,
        start: () => {
          signal.removeEventListener("abort", leave);
          active.add(key);
          task()
            .then(resolve, reject)
            .finally(() => {
              active.delete(key);
              next();
            });
        },
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(entry), 1);
        reject(stopped());
      };
      signal.addEventListener("abort", leave, { once: true });
      waiting.push(entry);
      next();
    });
  };
}

export const limitSourceRequest = createLimiter(MAX_SOURCE_REQUESTS);
