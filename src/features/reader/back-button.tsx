// SPDX-License-Identifier: GPL-3.0-or-later

import { useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { LeaveReaderLink } from "./leave";
import { goToLibrary } from "./library-place";

/** How long the arrow is held for the library. */
export const HOLD_MS = 500;

/**
 * The last part of the hold, waited for on its own. A busy page can run an overdue timer before a
 * release that has long happened; this leaves that release the time to be handled first.
 */
const SETTLE_MS = 50;

const HINTED = "panelarr-hold-hint";

/** Says once, to someone who taps (a mouse finds the tooltip), that holding does more. */
function hint() {
  try {
    if (localStorage.getItem(HINTED)) return;
    localStorage.setItem(HINTED, "1");
    toast("Tip: hold the reader's back arrow to go to your library.");
  } catch {
    // Storage turned off: no hint.
  }
}

/**
 * The finger or button still down when the library appears ends in a click on whatever is under
 * it there: stopped, until something is pressed anew.
 */
function swallowRelease() {
  const stop = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const done = () => {
    window.removeEventListener("click", stop, true);
    window.removeEventListener("pointerdown", done, true);
    window.removeEventListener("keydown", done, true);
  };
  window.addEventListener("click", stop, true);
  window.addEventListener("pointerdown", done, true);
  window.addEventListener("keydown", done, true);
}

/**
 * The reader's back arrow: a tap leaves for the series page at once, holding it goes to the
 * library. The reader's menu has the library too, for those who don't hold.
 */
export function BackButton({ workId, tabIndex }: { workId: string; tabIndex: number }) {
  const router = useRouter();
  // `timer` is set for as long as the press may still become a hold.
  const press = useRef({ timer: 0, since: 0, held: false, touch: false, x: 0, y: 0 });
  const release = () => {
    window.clearTimeout(press.current.timer);
    press.current.timer = 0;
  };
  const leaveForLibrary = () => {
    release();
    press.current.held = true;
    swallowRelease();
    goToLibrary(router);
  };
  useEffect(() => () => window.clearTimeout(press.current.timer), []);
  return (
    <Button variant="ghost" size="icon" asChild tabIndex={tabIndex}>
      <LeaveReaderLink
        workId={workId}
        aria-label="Close the reader"
        title="Close the reader (hold: library)"
        // A link's own drag and long-press menu would take the hold away.
        draggable={false}
        className="touch-manipulation select-none [-webkit-touch-callout:none]"
        onContextMenu={(event) => {
          if (press.current.touch) event.preventDefault();
        }}
        onPointerDown={(event) => {
          release();
          press.current.held = false;
          press.current.touch = event.pointerType !== "mouse";
          press.current.x = event.clientX;
          press.current.y = event.clientY;
          if (event.button !== 0) return;
          press.current.since = event.timeStamp;
          press.current.timer = window.setTimeout(() => {
            press.current.timer = window.setTimeout(leaveForLibrary, SETTLE_MS);
          }, HOLD_MS - SETTLE_MS);
        }}
        onPointerMove={(event) => {
          if (Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) release();
        }}
        onPointerUp={(event) => {
          // How long it was down decides, by when the events happened: a busy page can handle the
          // release before the timer that was due first.
          if (press.current.timer && event.timeStamp - press.current.since >= HOLD_MS) leaveForLibrary();
          else release();
        }}
        onPointerLeave={release}
        onPointerCancel={release}
        onKeyDown={() => {
          press.current.held = false;
          press.current.touch = false;
        }}
        onClick={(event) => {
          // The release after a hold is not a tap.
          if (press.current.held) event.preventDefault();
          else if (press.current.touch) hint();
        }}
      >
        <ArrowLeft aria-hidden />
      </LeaveReaderLink>
    </Button>
  );
}
