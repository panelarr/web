// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { createLimiter } from "./search-limit";

function held() {
  const started: string[] = [];
  const done = new Map<string, () => void>();
  const task = (name: string) => () =>
    new Promise<string>((resolve) => {
      started.push(name);
      done.set(name, () => resolve(name));
    });
  const finish = async (name: string) => {
    done.get(name)?.();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { started, task, finish };
}

const never = () => new AbortController().signal;

describe("limiting requests to sources", () => {
  it("runs three at a time, in the order asked", async () => {
    const run = createLimiter(3);
    const { started, task, finish } = held();
    for (const name of ["a", "b", "c", "d", "e"]) void run(name, never(), task(name));
    expect(started).toEqual(["a", "b", "c"]);
    await finish("b");
    expect(started).toEqual(["a", "b", "c", "d"]);
  });

  it("asks one source one thing at a time, without holding the others back", async () => {
    const run = createLimiter(3);
    const { started, task, finish } = held();
    void run("a", never(), task("a1"));
    void run("a", never(), task("a2"));
    void run("b", never(), task("b1"));
    expect(started).toEqual(["a1", "b1"]);
    await finish("a1");
    expect(started).toEqual(["a1", "b1", "a2"]);
  });

  it("never starts what was stopped while it waited", async () => {
    const run = createLimiter(1);
    const { started, task, finish } = held();
    const stop = new AbortController();
    void run("a", never(), task("a"));
    const stopped = run("b", stop.signal, task("b"));
    void run("c", never(), task("c"));
    stop.abort();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
    await finish("a");
    expect(started).toEqual(["a", "c"]);
  });

  it("frees the place of a task that failed", async () => {
    const run = createLimiter(1);
    await expect(run("a", never(), () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    await expect(run("a", never(), () => Promise.resolve("yes"))).resolves.toBe("yes");
  });
});
