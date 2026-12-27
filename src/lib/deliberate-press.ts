// SPDX-License-Identifier: GPL-3.0-or-later

// What can't be undone needs a press of its own. A question opens where the finger or the
// pointer already is (on a phone its confirm button is as wide as the dialog), so the second
// press of a double tap or double click would answer it unread. No delay is asked of anyone:
// only presses that carry on from one made somewhere else, or that repeat one already taken,
// are refused. The keyboard and assistive technology press without a position, and pass.

/** Presses closer than this, in time and place, are one run: a double or triple tap. */
const RUN_MS = 500;
const RUN_PX = 50;

interface Run {
  /** What the first press of the run landed on. */
  origin: Node | null;
  /** The button that has already taken a press of this run. */
  used?: Element;
  at: number;
  x: number;
  y: number;
}

let run: Run | undefined;

if (typeof window !== "undefined") {
  window.addEventListener(
    "pointerdown",
    ({ target, timeStamp: at, clientX: x, clientY: y }) => {
      // No position: not a press on the screen (some assistive technology, scripts).
      if (x === 0 && y === 0) run = undefined;
      else if (run && at - run.at < RUN_MS && Math.hypot(x - run.x, y - run.y) < RUN_PX)
        Object.assign(run, { at, x, y });
      else run = { origin: target instanceof Node ? target : null, at, x, y };
    },
    true,
  );
  // However long it was held, a press counts from its release: the click comes right after.
  window.addEventListener(
    "pointerup",
    ({ timeStamp }) => {
      if (run) run.at = timeStamp;
    },
    true,
  );
}

/**
 * For `onClickCapture` of a button that does what can't be undone (or what the next button
 * would get by accident): stops a press that wasn't meant for it before anything acts on it.
 */
export function deliberatePress(event: {
  currentTarget: Element;
  detail: number;
  timeStamp: number;
  preventDefault: () => void;
  stopPropagation: () => void;
}): void {
  // detail 0: activated by keyboard or assistive technology.
  if (event.detail === 0 || !run || event.timeStamp - run.at > RUN_MS) return;
  const button = event.currentTarget;
  if (button.contains(run.origin) && run.used !== button) {
    run.used = button;
    return;
  }
  event.preventDefault();
  event.stopPropagation();
}
