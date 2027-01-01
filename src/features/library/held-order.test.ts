// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { keepOrder } from "./held-order";

describe("keeping the order", () => {
  const keep = (held: string[], fresh: string[]) => keepOrder(held, fresh, (item) => item);

  it("lets no card change places, drops what is gone and puts what is new at the end", () => {
    expect(keep(["a", "b", "c"], ["c", "new", "a"])).toEqual(["a", "c", "new"]);
  });

  it("shows nothing twice", () => {
    expect(keep(["a", "a"], ["b", "a", "b"])).toEqual(["a", "b"]);
  });
});
