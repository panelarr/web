// SPDX-License-Identifier: GPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetPage, meetPerson, page } from "./person";

beforeEach(() => {
  vi.spyOn(page, "reload").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** The next page of the same tab, and `/me` naming `id` to it. */
function nextPage(id: string) {
  forgetPage();
  return meetPerson(id, "a-session");
}

describe("what a tab keeps of one person", () => {
  it("the library's place stays for them and is dropped for the next person", () => {
    nextPage("first");
    sessionStorage.setItem("panelarr-library-place", "kept");
    nextPage("first");
    expect(sessionStorage.getItem("panelarr-library-place")).toBe("kept");
    nextPage("second");
    expect(sessionStorage.getItem("panelarr-library-place")).toBeNull();
  });

  it("storage that won't replace who was here doesn't build the page anew again and again", () => {
    nextPage("first");
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      const old = this.getItem(key);
      if (old !== null && old !== value) throw new DOMException("refused", "QuotaExceededError");
      write.call(this, key, value);
    });
    expect(nextPage("second")).toBe(false);
    expect(nextPage("second")).toBe(true);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });
});
