// SPDX-License-Identifier: GPL-3.0-or-later

// Apart from the page's components on purpose: the router reads the address before a page's
// code loads, so this file and what it imports are part of the first visit's download.

import { type CatalogSort, SORT_LABELS } from "./labels";

/** The catalogue's search and filters, as kept in the URL. */
export interface CatalogSearch {
  q?: string | undefined;
  type?: string[] | undefined;
  status?: string[] | undefined;
  genre?: string[] | undefined;
  year_from?: number | undefined;
  year_to?: number | undefined;
  sort?: CatalogSort | undefined;
  reverse?: boolean | undefined;
}

const strings = (value: unknown, max: number): string[] | undefined => {
  const list = (Array.isArray(value) ? value : value === undefined ? [] : [value])
    .filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 100)
    .slice(0, max);
  return list.length > 0 ? list : undefined;
};

export const year = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1800 && n <= 3000 ? n : undefined;
};

/** Reads the search from the URL, dropping anything the server wouldn't accept. */
export function validateCatalogSearch(search: Record<string, unknown>): CatalogSearch {
  const out: CatalogSearch = {};
  if (typeof search.q === "string" && search.q.trim()) out.q = search.q.slice(0, 200);
  const type = strings(search.type, 20);
  if (type) out.type = type.filter((t) => /^[a-z_]{1,40}$/.test(t));
  const status = strings(search.status, 10);
  if (status) out.status = status.filter((s) => /^[a-z_]{1,40}$/.test(s));
  const genre = strings(search.genre, 20);
  if (genre) out.genre = genre;
  const from = year(search.year_from);
  if (from) out.year_from = from;
  const to = year(search.year_to);
  if (to) out.year_to = to;
  if (typeof search.sort === "string" && search.sort in SORT_LABELS) out.sort = search.sort as CatalogSort;
  if (search.reverse === true || search.reverse === "true") out.reverse = true;
  for (const key of ["type", "status"] as const) if (out[key]?.length === 0) delete out[key];
  return out;
}
