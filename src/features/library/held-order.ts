// SPDX-License-Identifier: GPL-3.0-or-later

import { useRef } from "react";

/**
 * `fresh` with the items that were in `held` in the order they had there, and the ones that
 * weren't after them, so that none changes places with another. Items gone from `fresh` go.
 */
export function keepOrder<T>(held: readonly string[], fresh: readonly T[], getKey: (item: T) => string): T[] {
  const left = new Map(fresh.map((item) => [getKey(item), item]));
  const kept = held.flatMap((key) => {
    const item = left.get(key);
    left.delete(key);
    return item === undefined ? [] : [item];
  });
  return [...kept, ...left.values()];
}

/**
 * Keeps the order of a list that is read again while it is looked at. It is sorted afresh when
 * `choice` changes (another view, sort or search), and the next time the page is opened.
 * Nothing is held before `settled`: what is still on the way when the page opens sorts it.
 */
export function useHeldOrder<T>(fresh: T[], getKey: (item: T) => string, choice: string, settled: boolean): T[] {
  const held = useRef<{ choice: string; keys: string[] }>(undefined);
  const shown = held.current?.choice === choice ? keepOrder(held.current.keys, fresh, getKey) : fresh;
  if (held.current?.choice !== choice) held.current = undefined;
  if ((settled || held.current) && shown.length > 0) held.current = { choice, keys: shown.map(getKey) };
  return shown;
}
