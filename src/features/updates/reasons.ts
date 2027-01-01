// SPDX-License-Identifier: GPL-3.0-or-later

import type { components } from "@/api/schema.gen";

type Item = components["schemas"]["UpdateRunItem"];

/** What the reader of a line may do about it. */
export interface Reader {
  /** Turns sources on and changes their settings and the solvers. */
  admin: boolean;
  /** May attach another source to a series. */
  fixer: boolean;
}

export type Place = "sources" | "plugins" | "solvers" | "series";

export interface LineNote {
  text: string;
  /** Where the next step is taken. */
  links?: Place[];
}

interface Todo {
  text: string;
  links?: Place[];
}

interface Reason {
  /** What happened, in one sentence. */
  what: string;
  /** What Panelarr does by itself about a line that failed for good, or was skipped. */
  again: string;
  /** What it does by itself about a line that waits to be tried again. */
  waiting: string;
  /** What there is to do, if anything. */
  todo: (reader: Reader) => Todo;
}

const LATER = "Panelarr tries again at a later update.";
const STILL = "Panelarr checks it again later by itself.";

const nothing = (): Todo => ({ text: "There is nothing you need to do." });

/** Another source for the series: only some people may attach one. */
const otherSource = (lead: string, { fixer }: Reader): Todo =>
  fixer
    ? { text: `${lead} choose another source on the series' page.`, links: ["series"] }
    : { text: `${lead} an admin can add another source for the series.` };

const REASONS = {
  rate_limited: {
    what: "The source asked Panelarr to slow down.",
    again: LATER,
    waiting: STILL,
    todo: nothing,
  },
  unreachable: {
    what: "The source is down or didn't answer in time.",
    again: LATER,
    waiting: STILL,
    todo: (reader) => otherSource("There is nothing to do for now. If it goes on for days,", reader),
  },
  challenge: {
    what: "The source's site asks for proof that a person is visiting.",
    again: "Such checks often stop after a while, and Panelarr tries again by itself.",
    waiting: `Such checks often stop after a while. ${STILL}`,
    todo: ({ admin }) =>
      admin
        ? { text: "If it goes on, set up or test a solver in Admin → Network.", links: ["solvers"] }
        : { text: "If it goes on, an admin can set up a service that answers such checks." },
  },
  refused: {
    what: "The source refused the request or asks for a login.",
    again: "This is often a short block, and Panelarr tries again by itself.",
    waiting: `This is often a short block. ${STILL}`,
    todo: ({ admin }) =>
      admin
        ? { text: "If it goes on, check the source's settings in Admin → Sources.", links: ["sources"] }
        : { text: "If it goes on, an admin can check the source's settings." },
  },
  gone: {
    what: "The source no longer has this series, or the source itself was removed.",
    again: "Panelarr looks again at a later update.",
    waiting: STILL,
    todo: (reader) => otherSource("If it stays like this,", reader),
  },
  unsupported: {
    what: "The source can't do this the way it is set up.",
    again: "Trying again is unlikely to help.",
    waiting: "Panelarr still checks it again later by itself, but that is unlikely to help.",
    todo: (reader) =>
      reader.admin
        ? { text: "Change its settings in Admin → Sources, or use another source.", links: ["sources"] }
        : otherSource("To read on,", reader),
  },
  // A line says this for a source that is off, one whose language or plugin is off and one that
  // isn't installed alike, so the words have to fit all of them.
  source_off: {
    what: "The source, its language or its plugin is turned off, or the source is no longer installed.",
    again: "Updates check the series there again once the source is back.",
    waiting: "Panelarr checks it again later by itself, which works once the source is back.",
    todo: ({ admin }) =>
      admin
        ? {
            text: "Turn the source on in Admin → Sources. If it isn't listed there (its language is off, or it isn't installed), or its plugin is off, see to that in Admin → Plugins.",
            links: ["sources", "plugins"],
          }
        : { text: "Only an admin can bring it back." },
  },
  not_attached: {
    what: "This source was taken off the series during the update.",
    again: "",
    waiting: "",
    todo: nothing,
  },
  other: {
    what: "Its chapters couldn't be fetched.",
    again: LATER,
    waiting: STILL,
    todo: ({ fixer }) =>
      fixer
        ? { text: "If it keeps failing, open the series and check its sources.", links: ["series"] }
        : { text: "If it keeps failing, an admin can check the series' sources." },
  },
} satisfies Record<string, Reason>;

export type Code = keyof typeof REASONS;

/** A code this app doesn't know, or none, is `other`. */
export const reasonCode = (code: string | undefined): Code =>
  code && Object.hasOwn(REASONS, code) ? (code as Code) : "other";

export const reasonTitle = (code: Code): string => REASONS[code].what;

/** What happened and what there is to do, in words. The server's own text is under Details. */
export function itemNote(item: Pick<Item, "state" | "error" | "error_code">, reader: Reader): LineNote | undefined {
  const reason: Reason = REASONS[reasonCode(item.error_code)];
  const join = (...parts: string[]) => parts.filter(Boolean).join(" ");
  const advise = (again: string): LineNote => {
    const { text, links } = reason.todo(reader);
    return { text: join(reason.what, again, text), ...(links ? { links } : {}) };
  };
  switch (item.state) {
    case "failed":
      return advise(reason.again);
    // Another try is coming right away: nothing to do yet.
    case "queued":
      return item.error ? { text: join(reason.what, "Panelarr tries again by itself.") } : undefined;
    // A source that keeps failing makes its lines wait, also those that somebody has to see to.
    case "waiting":
      // Without an error it only waits for its turn, or for its source's rest.
      return item.error
        ? advise(reason.waiting)
        : { text: "Waits for its source, which keeps failing, or for its turn. Panelarr checks it later by itself." };
    case "skipped":
      return item.error_code ? advise(reason.again) : { text: "There was nothing to check." };
    default:
      return undefined;
  }
}
