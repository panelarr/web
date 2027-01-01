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

export type Place = "sources" | "solvers" | "series";

export interface LineNote {
  text: string;
  /** Where the next step is taken. */
  link?: Place;
}

interface Reason {
  /** What happened, in one sentence. */
  what: string;
  /** What Panelarr does by itself about a line that failed for good. */
  again: string;
  /** What there is to do, if anything. */
  todo: (reader: Reader) => { text: string; link?: Place | undefined };
}

const LATER = "Panelarr tries again at a later update.";

const nothing = () => ({ text: "There is nothing you need to do." });

/** Another source for the series: only some people may attach one. */
const otherSource = (lead: string, { fixer }: Reader) =>
  fixer
    ? { text: `${lead} choose another source on the series' page.`, link: "series" as const }
    : { text: `${lead} an admin can add another source for the series.` };

const REASONS = {
  rate_limited: {
    what: "The source asked Panelarr to slow down.",
    again: LATER,
    todo: nothing,
  },
  unreachable: {
    what: "The source is down or didn't answer in time.",
    again: LATER,
    todo: (reader) => otherSource("There is nothing to do for now. If it goes on for days,", reader),
  },
  challenge: {
    what: "The source's site asks for proof that a person is visiting.",
    again: "Such checks often stop after a while, and Panelarr tries again by itself.",
    todo: ({ admin }) =>
      admin
        ? { text: "If it goes on, set up or test a solver in Admin → Network.", link: "solvers" }
        : { text: "If it goes on, an admin can set up a service that answers such checks." },
  },
  refused: {
    what: "The source refused the request or asks for a login.",
    again: "This is often a short block, and Panelarr tries again by itself.",
    todo: ({ admin }) =>
      admin
        ? { text: "If it goes on, check the source's settings in Admin → Sources.", link: "sources" }
        : { text: "If it goes on, an admin can check the source's settings." },
  },
  gone: {
    what: "The source no longer has this series, or the source itself was removed.",
    again: "Panelarr looks again at a later update.",
    todo: (reader) => otherSource("If it stays like this,", reader),
  },
  unsupported: {
    what: "The source can't do this the way it is set up.",
    again: "Trying again is unlikely to help.",
    todo: (reader) =>
      reader.admin
        ? { text: "Change its settings in Admin → Sources, or use another source.", link: "sources" }
        : otherSource("To read on,", reader),
  },
  source_off: {
    what: "The source is turned off or no longer installed.",
    again: "Updates check the series there again once the source is back on.",
    todo: ({ admin }) =>
      admin
        ? { text: "Turn it on in Admin → Sources.", link: "sources" }
        : { text: "Only an admin can turn it on again." },
  },
  not_attached: {
    what: "This source was taken off the series during the update.",
    again: "",
    todo: nothing,
  },
  other: {
    what: "Its chapters couldn't be fetched.",
    again: LATER,
    todo: () => ({ text: "If it keeps failing, open the series and check its sources.", link: "series" }),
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
  switch (item.state) {
    case "failed": {
      const { text, link } = reason.todo(reader);
      return { text: join(reason.what, reason.again, text), ...(link ? { link } : {}) };
    }
    // Another try is coming: nothing to do yet.
    case "queued":
      return item.error ? { text: join(reason.what, "Panelarr tries again by itself.") } : undefined;
    case "waiting": {
      const later = "It is checked later by itself; there is nothing you need to do.";
      // Without an error it only waits for its turn, or for its source's rest.
      return {
        text: item.error
          ? join(reason.what, later)
          : "Waits for its source, which keeps failing, or for its turn. It is checked later; there is nothing you need to do.",
      };
    }
    case "skipped": {
      if (!item.error_code) return { text: "There was nothing to check." };
      const { text, link } = reason.todo(reader);
      return { text: join(reason.what, reason.again, text), ...(link ? { link } : {}) };
    }
    default:
      return undefined;
  }
}
