// SPDX-License-Identifier: GPL-3.0-or-later

// A page is one person's: whoever `/me` named for it. Somebody else can sign in under it, in another
// tab or in this one after a sign-out; once `/me` names them, the page is built anew, and nothing
// more leaves the old one. The API client does the comparing (client.ts).

import { DEFAULT_PREFS, PREFS_KEY, STORAGE_KEY as THEME_KEY, themeStore } from "@/theme/theme";

/** Kept on an object so tests can watch it instead of reloading jsdom. */
export const page = {
  reload(): void {
    window.location.reload();
  },
};

/** Who was here last: in this browser (local storage) and in this tab (session storage). */
const LAST = "panelarr-person";
/** What the browser keeps of one person's choices, beyond what the server has. */
const BROWSER_KEPT = [THEME_KEY, PREFS_KEY, "panelarr-search-sources"];
const TAB_KEPT = ["panelarr-library-place"];

let userId: string | undefined;
/** The CSRF token of the session known to be theirs. */
let session: string | undefined;
let leaving = false;

/** Run just before the page is built anew for another person: the last moment to set something aside. */
export const beforeReload = new Set<() => void>();

export const pagePerson = () => ({ userId, session });

/** The page is being built anew: nothing more of it goes out. */
export const isLeaving = () => leaving;

/** Notes who was here, and drops what `storage` kept for somebody else. True if there was somebody else. */
function handOver(storage: () => Storage, keys: string[], id: string, before?: string): boolean {
  let last = before;
  try {
    last ??= storage().getItem(LAST) ?? undefined;
    // The old ID goes before the new one is written: storage that refuses the write then holds
    // nobody, and the next page isn't built anew for the same change again.
    if (last !== undefined && last !== id) for (const key of [...keys, LAST]) storage().removeItem(key);
    storage().setItem(LAST, id);
  } catch {
    // Storage blocked: nothing is kept there either.
  }
  return last !== undefined && last !== id;
}

/**
 * `/me` named `id`, asked for in the session `token` (undefined if that changed while it was asked).
 * False if the page was somebody else's: it is being built anew, and the answer is not for it.
 */
export function meetPerson(id: string, token: string | undefined): boolean {
  if (handOver(() => localStorage, BROWSER_KEPT, id)) themeStore.setState(() => DEFAULT_PREFS);
  if (handOver(() => sessionStorage, TAB_KEPT, id, userId)) {
    leaving = true;
    for (const setAside of beforeReload) setAside();
    page.reload();
    return false;
  }
  userId = id;
  session = token;
  return true;
}

/** For tests, which open one page after another in the same process. */
export function forgetPage(): void {
  userId = undefined;
  session = undefined;
  leaving = false;
}
