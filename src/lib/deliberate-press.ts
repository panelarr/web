// SPDX-License-Identifier: GPL-3.0-or-later

// What can't be undone needs a press of its own. A question opens where the finger or the
// pointer already is (on a phone its confirm button is as wide as the dialog), so the second
// press of a double tap or double click would answer it unread. No delay is asked of anyone:
// only presses that carry on from one made somewhere else, or that repeat one already taken,
// are refused. The keyboard and assistive technology press without a position, and pass.

/** Presses closer than this, in time and place, are one run: a double or triple tap. */
const RUN_MS = 500;
const RUN_PX = 50;
/** The most one frame counts for in that time: a slow page's frames in full, a stuck one's not. */
const FRAME_MS = 200;

interface Run {
  /** What the first press of the run landed on. */
  origin: Node | null;
  /** The button that has already taken a press of this run. */
  used?: Element;
  x: number;
  y: number;
}

let run: Run | undefined;
/** The run of the press being made: held for long, it goes on until it is let go. */
let pressed: Run | undefined;
let frame = 0;

/**
 * The run ends once the page has shown what the last press did for long enough. That is counted in
 * frames drawn, not by the clock: while the page is stuck nobody can read it, and a press made
 * meanwhile can arrive late and look like one of its own (WebKit stamps it when it's handled).
 */
function endLater() {
  cancelAnimationFrame(frame);
  let shown = 0;
  let before: number | undefined;
  const drawn = (now: number) => {
    if (before !== undefined) shown += Math.min(now - before, FRAME_MS);
    before = now;
    if (shown >= RUN_MS) run = undefined;
    else frame = requestAnimationFrame(drawn);
  };
  frame = requestAnimationFrame(drawn);
}

if (typeof window !== "undefined") {
  window.addEventListener(
    "pointerdown",
    ({ target, clientX: x, clientY: y }) => {
      // No position: not a press on the screen (some assistive technology, scripts).
      if (x === 0 && y === 0) run = undefined;
      else if (run && Math.hypot(x - run.x, y - run.y) < RUN_PX) Object.assign(run, { x, y });
      else run = { origin: target instanceof Node ? target : null, x, y };
      pressed = run;
      endLater();
    },
    true,
  );
  // However long it was held, a press counts from its release: the click comes right after.
  window.addEventListener(
    "pointerup",
    () => {
      run = pressed;
      endLater();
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
  preventDefault: () => void;
  stopPropagation: () => void;
}): void {
  // detail 0: activated by keyboard or assistive technology.
  if (event.detail === 0 || !run) return;
  const button = event.currentTarget;
  if (button.contains(run.origin) && run.used !== button) {
    run.used = button;
    return;
  }
  event.preventDefault();
  event.stopPropagation();
}
