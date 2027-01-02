// SPDX-License-Identifier: GPL-3.0-or-later

import createFetchClient, { type Middleware } from "openapi-fetch";
import createQueryHooks from "openapi-react-query";
import { ApiError, errorFromResponse, networkError } from "./errors";
import type { paths } from "./schema.gen";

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

/**
 * Sends the CSRF token with every request that changes something: the session cookie
 * alone isn't enough for those. A request that names a token itself is meant for that session
 * only: the server refuses it in any other.
 */
export const csrfMiddleware: Middleware = {
  onRequest({ request }) {
    if (SAFE_METHODS.has(request.method)) return undefined;
    const token = readCookie(CSRF_COOKIE);
    if (token && !request.headers.has(CSRF_HEADER)) request.headers.set(CSRF_HEADER, token);
    return request;
  },
};

/** The session each request was asked in. */
const askedIn = new WeakMap<Request, string | undefined>();

/**
 * Turns every failure into an ApiError, so callers and TanStack Query see one shape.
 * "Signed out" that arrives after somebody has signed in again, in another tab, is about the
 * session before: it gets another code, so nobody ends the new one over it.
 */
export const errorMiddleware: Middleware = {
  onRequest({ request }) {
    askedIn.set(request, readCookie(CSRF_COOKIE));
    return undefined;
  },
  async onResponse({ request, response }) {
    if (response.ok) return undefined;
    const error = await errorFromResponse(response);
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

export const api = createFetchClient<paths>({
  baseUrl: apiBaseUrl(),
  credentials: "same-origin",
  // Late-bound so tests (and MSW) can replace the global fetch.
  fetch: (request) => globalThis.fetch(request),
});
api.use(csrfMiddleware, errorMiddleware);

/** TanStack Query hooks for every operation: `$api.useQuery("get", "/system/info")`. */
export const $api = createQueryHooks(api);
