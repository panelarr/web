// SPDX-License-Identifier: GPL-3.0-or-later

// The route's search validator ships with the first download (see the router's code
// splitting), so it stays apart from the rest of the import page.

/** The preview's tabs, in the order a user goes through them (`pending` has none). */
export const OUTCOME_TABS = [
  "ready",
  "in_library",
  "needs_choice",
  "not_found",
  "source_missing",
  "not_allowed",
] as const;
export type OutcomeTab = (typeof OUTCOME_TABS)[number];

export function isOutcomeTab(value: unknown): value is OutcomeTab {
  return OUTCOME_TABS.some((tab) => tab === value);
}
