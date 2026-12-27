// SPDX-License-Identifier: GPL-3.0-or-later

/** Why a pair isn't joined unless an admin says so, in plain words. */
const REASONS: Record<string, string> = {
  different_series:
    "A source has a different series on each of the two (two seasons or a remake, say), so chapter 5 of one may not be chapter 5 of the other.",
  rejected_series: "Someone rejected, by hand, a series that the other title has attached.",
  hides_work:
    "Someone who follows one of them would no longer see it: their sources or their content rating don't allow the title that stays.",
  apart_from_third:
    "One of the two is kept apart from a third title and the other isn't. The catalogue says all three are one, so you have to say which belong together.",
};

export const reasonText = (reason: string) => REASONS[reason] ?? `A reason this version doesn't know: ${reason}.`;

/** Why the last attempt didn't join a pair. */
const PROBLEMS: Record<string, string> = {
  held: "Not joined: a reason against it had appeared by its turn.",
  changed: "Not joined: it changed while it waited. Compare the two again.",
  failed: "Joining it failed. The server's log says why.",
};

export const problemText = (problem: string) => PROBLEMS[problem] ?? `Not joined: ${problem}.`;
