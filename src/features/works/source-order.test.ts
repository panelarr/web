// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { applyMove, prioritiesFor } from "./source-order";

/** Writes needed, after checking that the result is the order asked for. */
function writes(current: number[]): number {
  const next = prioritiesFor(current);
  for (let i = 1; i < next.length; i++) expect(next[i - 1]).toBeGreaterThan(next[i] as number);
  for (const value of next) {
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(1000);
  }
  return next.filter((value, i) => value !== current[i]).length;
}

describe("priorities for an order", () => {
  it("writes only what has to change", () => {
    expect(writes([30, 20, 10])).toBe(0);
    // The last one to the top, and one between two others.
    expect(writes([0, 30, 20, 10])).toBe(1);
    expect(writes([30, 0, 20, 10])).toBe(1);
  });

  it("tells equal ones apart, keeping a new series' 0 at the bottom", () => {
    expect(prioritiesFor([0, 0, 0])).toEqual([20, 10, 0]);
    expect(writes([0, 0])).toBe(1);
  });

  it("stays in range with priorities set by hand", () => {
    writes([1000, 1000, 1000]);
    writes([-5, -10, -1000]);
    writes([3, 1000, 999, 0, 2, 1]);
    writes([2, 0, 1]);
  });

  it("fits any order of many ties", () => {
    for (let n = 2; n < 6; n++) {
      for (let code = 0; code < 4 ** n; code++) {
        writes(Array.from({ length: n }, (_, i) => [0, 1, 999, 1000][Math.floor(code / 4 ** i) % 4] as number));
      }
    }
  });
});

describe("a move", () => {
  const ids = ["a", "b", "c"];

  it("is applied to the order there is", () => {
    expect(applyMove(ids, { id: "c", first: true })).toEqual(["c", "a", "b"]);
    expect(applyMove(ids, { id: "c", before: "b" })).toEqual(["a", "c", "b"]);
    expect(applyMove(ids, { id: "a", after: "b" })).toEqual(["b", "a", "c"]);
    expect(applyMove(ids, { id: "a", before: null })).toEqual(["b", "c", "a"]);
  });

  it("is refused when what it names has gone", () => {
    expect(applyMove(ids, { id: "x", first: true })).toBeUndefined();
    expect(applyMove(ids, { id: "a", before: "x" })).toBeUndefined();
    expect(applyMove(ids, { id: "a", after: "x" })).toBeUndefined();
  });
});
