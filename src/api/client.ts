// SPDX-License-Identifier: GPL-3.0-or-later

import createFetchClient, { type Middleware } from "openapi-fetch";
import createQueryHooks from "openapi-react-query";
import { ApiError, errorFromResponse, networkError } from "./errors";
import { isLeaving, meetPerson, pagePerson } from "./person";
import type { components, paths } from "./schema.gen";

/** The API's base URL, relative to the app's <base href> so a URL base needs no rebuild. */
export function apiBaseUrl(): string {
  return new URL("api/v1", document.baseURI).href;
}

/** Readable, and new with every session: who signs in next, in any tab, has another token. */
export const CSRF_COOKIE = "panelarr_csrf";
export const CSRF_HEADER = "X-CSRF-Token";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function readCookie(name: string): string | undefined {
  for (const part of document.cookie.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

/** These begin a session: their answers are about whoever signs in, not about who the page is for. */
const SIGNS_IN = new Set(["/auth/login", "/auth/invites/accept", "/auth/invites/check", "/setup/admin"]);

/** Never settles: for what a page that is being built anew still asks or is answered. */
const never = () => new Promise<never>(() => {});

/** Reads `/me` to learn whose the session now is; the answer is compared below. */
async function askWho(): Promise<void> {
  await api.GET("/me");
}

/**
 * The token to change something with: the session cookie's, once that session is known to be the
 * page's person's. Who it is gets asked first if someone has signed in since.
 */
async function pageToken(): Promise<string | undefined> {
  const cookie = readCookie(CSRF_COOKIE);
  if (!cookie || pagePerson().userId === undefined || cookie === pagePerson().session) return cookie;
  await askWho();
  return pagePerson().session;
}

/**
 * Sends the CSRF token with every request that changes something: the session cookie
 * alone isn't enough for those. A request that names a token itself is meant for that session
 * only: the server refuses it in any other. So nothing goes out in another person's name.
 */
export const csrfMiddleware: Middleware = {
  async onRequest({ request, schemaPath }) {
    if (isLeaving()) await never();
    if (SAFE_METHODS.has(request.method) || request.headers.has(CSRF_HEADER)) return request;
    const token = SIGNS_IN.has(schemaPath) ? readCookie(CSRF_COOKIE) : await pageToken();
    if (token) request.headers.set(CSRF_HEADER, token);
    return request;
  },
};

/** The session each request was asked in. */
const askedIn = new WeakMap<Request, string | undefined>();
const sentAt = new WeakMap<Request, number>();

/**
 * Turns every failure into an ApiError, so callers and TanStack Query see one shape.
 * "Signed out" that arrives after somebody has signed in again, in another tab, is about the
 * session before: it gets another code, so nobody ends the new one over it.
 */
export const errorMiddleware: Middleware = {
  onRequest({ request }) {
    askedIn.set(request, readCookie(CSRF_COOKIE));
    sentAt.set(request, performance.now());
    return undefined;
  },
  async onResponse({ request, response }) {
    if (response.ok) return undefined;
    const error = await errorFromResponse(response);
    error.tookMs = performance.now() - (sentAt.get(request) ?? Number.NaN);
    const session = readCookie(CSRF_COOKIE);
    if (error.code === "unauthenticated" && session !== undefined && session !== askedIn.get(request)) {
      throw new ApiError({ status: error.status, code: "session_replaced", title: "You've signed in again since" });
    }
    throw error;
  },
  onError({ error }) {
    throw networkError(error);
  },
};

/**
 * Compares the person of each `/me` answer with the one the page is for, and asks for it when an
 * answer may be another session's, so that nothing of theirs is shown under this person's name.
 */
export const personMiddleware: Middleware = {
  async onResponse({ request, response, schemaPath }) {
    if (isLeaving()) await never();
    if (schemaPath === "/me" && request.method === "GET") {
      if (!response.ok) return undefined;
      const me = (await response.clone().json()) as components["schemas"]["Me"];
      const cookie = readCookie(CSRF_COOKIE);
      if (!meetPerson(me.user.id, cookie === askedIn.get(request) ? cookie : undefined)) await never();
      return undefined;
    }
    const cookie = readCookie(CSRF_COOKIE);
    const { userId, session } = pagePerson();
    if (!cookie || userId === undefined || SIGNS_IN.has(schemaPath)) return undefined;
    if (cookie !== session || askedIn.get(request) !== session) await askWho();
    return undefined;
  },
};

export const api = createFetchClient<paths>({
  baseUrl: apiBaseUrl(),
  credentials: "same-origin",
  // Late-bound so tests (and MSW) can replace the global fetch.
  fetch: (request) => globalThis.fetch(request),
});
// Answers pass through these from the last to the first.
api.use(csrfMiddleware, errorMiddleware, personMiddleware);

// Back at a tab under which someone has signed in: ask who, before anything is clicked.
if (typeof window !== "undefined") {
  const look = () => {
    const cookie = readCookie(CSRF_COOKIE);
    const { userId, session } = pagePerson();
    if (document.visibilityState === "hidden" || !cookie || userId === undefined || cookie === session) return;
    askWho().catch(() => {
      // No answer: the next request asks again.
    });
  };
  window.addEventListener("focus", look);
  document.addEventListener("visibilitychange", look);
}

/** TanStack Query hooks for every operation: `$api.useQuery("get", "/system/info")`. */
export const $api = createQueryHooks(api);
