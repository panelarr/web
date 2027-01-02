// SPDX-License-Identifier: GPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { pageUrls, refreshPageLists, samePlace } from "./page-lists";
import { createQueryClient } from "./query-client";
import type { components } from "./schema.gen";

type List = components["schemas"]["ChapterPages"];

const list = (origin: List["origin"], url: string) =>
  ({ origin, variant: { id: "v1" }, pages: [{ index: 0, url }] }) as unknown as List;

describe("page image addresses", () => {
  it("are left as the server gave them when they say what they show", () => {
    for (const [origin, query] of [
      ["source", "copy=v2"],
      ["source", "variant_id=v2"],
      ["file", "file=f1"],
    ] as const) {
      const url = `/api/v1/chapters/c/pages/0?${query}`;
      expect(pageUrls(list(origin, url))).toEqual([url]);
    }
  });

  it("name the copy the list is of, without losing a downloaded file", () => {
    expect(pageUrls(list("source", "/api/v1/chapters/c/pages/0"))).toEqual([
      "/api/v1/chapters/c/pages/0?variant_id=v1",
    ]);
    expect(pageUrls(list("file", "/api/v1/chapters/c/pages/0"))).toEqual(["/api/v1/chapters/c/pages/0?copy=v1"]);
  });
});

describe("the same place in another copy", () => {
  it("is as far through it, and keeps the start and end screens", () => {
    expect(samePlace(5, 12, 24)).toBe(10);
    expect(samePlace(9, 20, 21)).toBe(9);
    expect(samePlace(23, 24, 12)).toBe(11);
    expect(samePlace(-1, 12, 24)).toBe(-1);
    expect(samePlace(12, 12, 24)).toBe(24);
  });
});

describe("forgetting page lists", () => {
  it("drops those of the work that changed, and no others", () => {
    const client = createQueryClient();
    const key = (id: string) => ["get", "/chapters/{chapter_id}/pages", { params: { path: { chapter_id: id } } }];
    client.setQueryData(key("a"), { work_id: "w1" });
    client.setQueryData(key("b"), { work_id: "w2" });
    refreshPageLists(client, "w1");
    expect(client.getQueryData(key("a"))).toBeUndefined();
    expect(client.getQueryData(key("b"))).toBeDefined();
    refreshPageLists(client);
    expect(client.getQueryData(key("b"))).toBeUndefined();
  });
});
