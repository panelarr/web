// SPDX-License-Identifier: GPL-3.0-or-later

import { elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PageImage } from "./page-image";
import type { ReaderSettings } from "./settings";

/** How long a scroll must not have moved to count as over. */
const STILL_MS = 150;

/** A place in the chapter: how far into which item (its start, its pages, its end). */
interface Place {
  index: number;
  part: number;
}

/**
 * Pages side by side, scrolled sideways with native scrolling: left to right, or right to left
 * for manga. Each page fits the screen's height; only pages near the screen are rendered.
 */
export function HorizontalViewer({
  urls,
  startIndex,
  onIndexChange,
  settings,
  onMenu,
  renderStart,
  renderEnd,
  scroll,
}: {
  urls: readonly string[];
  startIndex: number;
  onIndexChange: (index: number) => void;
  settings: ReaderSettings;
  onMenu: () => void;
  renderStart: () => ReactNode;
  /** `goOn` is for the end's way to the next chapter: call it before leaving. */
  renderEnd: (goOn: () => void) => ReactNode;
  scroll?: { to: number | "forward" | "back"; id: number } | undefined;
}) {
  const container = useRef<HTMLDivElement>(null);
  const rtl = settings.direction === "rtl";
  const [height, setHeight] = useState(0);
  const sizes = useRef(new Map<number, { width: number; height: number }>());
  // Which way the reader's latest move went: on (1), back (-1), or nowhere (0). Only their input
  // says so: pages changing width, images arriving and a resized screen are no moves of theirs.
  const way = useRef(0);
  /** Their latest input tells no direction (the scrollbar, focus): the scroll it causes does. */
  const byScroll = useRef(false);
  const count = urls.length + 2;
  /** How wide a page is, or the space kept for one not seen yet. One mounted again starts at its own
   * width: at any other it would move what a turn is heading for, over and over. */
  const pageWidth = (page: number, h: number) => {
    const size = sizes.current.get(page);
    return size ? (h * size.width) / size.height : Math.round(h * 0.7);
  };

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    let width = element.clientWidth;
    let tall = element.clientHeight;
    const update = () => {
      if (element.clientWidth !== width || element.clientHeight !== tall) {
        width = element.clientWidth;
        tall = element.clientHeight;
        way.current = 0;
        byScroll.current = false;
      }
      setHeight(element.clientHeight);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const virtualizer = useVirtualizer({
    count,
    horizontal: true,
    isRtl: rtl,
    // It reads right-to-left positions as the browser gives them (negative) but writes them unsigned.
    scrollToFn: (offset, { adjustments = 0, behavior }, instance) => {
      const sign = rtl ? -1 : 1;
      elementScroll(sign * offset, { adjustments: sign * adjustments, behavior }, instance);
    },
    getScrollElement: () => container.current,
    estimateSize: (i) => {
      if (i === 0 || i === count - 1) return 320;
      // The viewer fills the screen: before it's measured, the window's height is the estimate (it's kept).
      return pageWidth(i - 1, height || window.innerHeight) + settings.pageGap;
    },
    overscan: Math.max(2, settings.preload),
  });
  // A page wholly before the screen that turns out another size never moves what's on it. (The
  // virtualizer's own rule lets it move after a scroll backwards.)
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    item.end <= (instance.scrollOffset ?? 0) + 1;

  // The place kept at the screen's start edge, whatever loads around it: the page it opened at,
  // then wherever a turn went, until the reader moves the pages by hand. Turned back, `from` is
  // where the screen began before: it stays on screen, so that no part between passes unseen when
  // a page turns out wider than the space kept for it.
  const held = useRef<(Place & { from?: Place }) | undefined>(
    startIndex > 0 ? { index: startIndex + 1, part: 0 } : undefined,
  );
  /** Where that put the screen. */
  const placed = useRef(Number.NaN);
  /** A turn is on its way there. */
  const landing = useRef(false);
  // Until the reader moves, nothing is reported: opening saves no progress of its own.
  const moved = useRef(false);
  const last = useRef(0);
  // The chapter is read once its last page has been shown to a reader going on: where the last
  // pages fit beside the chapter's end, they never get to the middle of the screen. A screen that
  // changes size moves the pages by itself, so it says nothing until the reader's next move.
  // Asking for the next chapter is going on too.
  /** The last page has been reported, and nothing before it since. */
  const told = useRef(false);
  const lastLoaded = () => sizes.current.has(urls.length - 1);
  /** The last page's box, loaded or not. */
  const lastPage = () => container.current?.querySelector(`[data-index="${urls.length}"]`)?.firstElementChild;
  /** Its far edge is on the screen: all of it has been. */
  const endOnScreen = (page: Element) => {
    const screen = container.current?.getBoundingClientRect();
    if (!screen) return false;
    const box = page.getBoundingClientRect();
    return rtl
      ? box.left >= screen.left - 1 && box.left < screen.right
      : box.right <= screen.right + 1 && box.right > screen.left;
  };
  const tellEnd = () => {
    told.current = true;
    reported.current = urls.length - 1;
    onIndexChange(urls.length - 1);
  };
  const showEnd = () => {
    if (way.current <= 0 || landing.current || told.current) return;
    if (reported.current > urls.length - 1 || !lastLoaded()) return;
    const page = lastPage();
    if (page && endOnScreen(page)) tellEnd();
  };
  /** The reader asks for the next chapter from the end: with the last page there, this one is read.
   * One that failed counts, as it does page by page; one still loading doesn't. */
  const goOn = () => {
    const page = lastPage();
    if (told.current || !page || (page.querySelector("img") && !lastLoaded())) return;
    if (endOnScreen(page)) tellEnd();
  };
  const showEndRef = useRef(showEnd);
  showEndRef.current = showEnd;
  /** Looks once the screen has been drawn. */
  const lookSoon = useRef(() => {
    requestAnimationFrame(() => showEndRef.current());
  }).current;

  /** The chapter's width when `last` was taken: a place can't be compared across a change of it. */
  const measured = useRef(0);
  const placeAt = (offset: number): Place | undefined => {
    const item = virtualizer.getVirtualItemForOffset(offset);
    return item && { index: item.index, part: (offset - item.start) / item.size };
  };
  const offsetOf = ({ index, part }: Place) => {
    const item = virtualizer.measurementsCache[index];
    return item ? item.start + part * item.size : 0;
  };
  /** Where the screen begins with the held place kept, as far as the chapter goes. */
  const heldOffset = (element: HTMLElement) => {
    if (!held.current) return Math.abs(element.scrollLeft);
    const { from } = held.current;
    const to = Math.max(offsetOf(held.current), from ? offsetOf(from) - element.clientWidth : 0);
    return Math.min(Math.max(0, to), element.scrollWidth - element.clientWidth);
  };
  const hold = (element: HTMLElement) => {
    placed.current = heldOffset(element);
    // Through the virtualizer, which then drops any correction of its own it still had waiting.
    virtualizer.scrollToOffset(placed.current);
    virtualizer.cancelScroll();
  };
  useLayoutEffect(() => {
    const element = container.current;
    if (!element || height === 0 || !held.current || landing.current) return;
    // Once the reader has moved, only pages changing size put it back: anything else that
    // scrolled was the reader (see onScroll).
    if (moved.current && Math.abs(heldOffset(element) - placed.current) < 0.5) return;
    hold(element);
    const lead = placeAt(Math.abs(element.scrollLeft));
    if (lead) last.current = lead.index + lead.part;
  });
  // Pages changing size shift the place without the reader: it's taken anew.
  useLayoutEffect(() => {
    const element = container.current;
    const total = virtualizer.getTotalSize();
    if (!element || height === 0 || total === measured.current) return;
    measured.current = total;
    const lead = placeAt(Math.abs(element.scrollLeft));
    if (lead) last.current = lead.index + lead.part;
  });

  // A turn is put where it was going once the scroll has stopped: pages arriving while it runs
  // move the target, and a smooth scroll can end short of it or not start at all (WebKit, right to
  // left, when the content's width changes meanwhile). Nothing is reported on the way, where
  // WebKit may first run backwards.
  const landingTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(landingTimer.current), []);
  const landWhenStill = () => {
    window.clearTimeout(landingTimer.current);
    let seen = Number.NaN;
    const check = () => {
      const element = container.current;
      if (!element || !landing.current) return;
      if (element.scrollLeft !== seen) {
        seen = element.scrollLeft;
        landingTimer.current = window.setTimeout(check, STILL_MS);
        return;
      }
      landing.current = false;
      hold(element);
      lookSoon();
      // Where it came to rest is where the reader is, even if that took no further scrolling.
      element.dispatchEvent(new Event("scroll"));
    };
    landingTimer.current = window.setTimeout(check, STILL_MS);
  };

  const reported = useRef(startIndex);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let frame = 0;
    // The reader's own hand on the page: a wheel, a swipe, the scrollbar, or tabbing to a button on
    // a page (which scrolls to it).
    const move = () => {
      moved.current = true;
      held.current = undefined;
      landing.current = false;
    };
    // A wheel or a finger says which way the reader is going, even where nothing is left to scroll.
    const goes = (along: number) => {
      way.current = Math.sign(along);
      lookSoon();
    };
    const onWheel = (event: WheelEvent) => {
      move();
      byScroll.current = false;
      // With Ctrl it zooms.
      if (event.ctrlKey) return;
      const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      const along = sideways ? event.deltaX * (rtl ? -1 : 1) : event.deltaY;
      if (along !== 0) goes(along);
    };
    let touched: number | undefined;
    const onTouchStart = (event: TouchEvent) => {
      touched = event.touches.length === 1 ? event.touches[0]?.clientX : undefined;
    };
    const onTouchMove = (event: TouchEvent) => {
      move();
      byScroll.current = false;
      const x = event.touches[0]?.clientX;
      if (touched === undefined || x === undefined || event.touches.length !== 1) return;
      const along = (touched - x) * (rtl ? -1 : 1);
      // More than a finger that only rests. Measured from where it last counted, so that a finger
      // going back says so at once.
      if (Math.abs(along) <= 10) return;
      touched = x;
      goes(along);
    };
    // The scrollbar, or the middle button's scrolling.
    const onPress = (event: MouseEvent) => {
      if (event.target !== element && event.button !== 1) return;
      move();
      way.current = 0;
      byScroll.current = true;
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target === element) return;
      move();
      byScroll.current = true;
    };
    const onScroll = () => {
      if (!moved.current || landing.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (landing.current) return;
        const at = Math.abs(element.scrollLeft);
        // Not where it was put: scrolled some other way (a screen reader, the middle button).
        if (Math.abs(at - placed.current) > 2) held.current = undefined;
        const middle = at + element.clientWidth / 2;
        const item = virtualizer.getVirtualItems().find((v) => v.start <= middle && v.end > middle);
        if (!item) return;
        // The middle of the screen can be behind the page opened at (near the chapter's end):
        // going on never takes the place back, nor going back on. Where input told no direction,
        // it's judged by the page at the start edge and how far into it.
        const lead = virtualizer.getVirtualItemForOffset(at);
        if (!lead) return;
        const place = lead.index + (at - lead.start) / lead.size;
        const total = virtualizer.getTotalSize();
        if (byScroll.current && total === measured.current && Math.abs(place - last.current) > 0.01)
          way.current = Math.sign(place - last.current);
        measured.current = total;
        last.current = place;
        const bound = way.current < 0 ? Math.min : Math.max;
        let page =
          way.current === 0
            ? reported.current
            : bound(reported.current, Math.min(urls.length, Math.max(-1, item.index - 1)));
        // Nothing reads the chapter but going on, past a last page that has loaded.
        if (
          page > reported.current &&
          page >= urls.length - 1 &&
          !(way.current > 0 && sizes.current.has(urls.length - 1))
        )
          page = Math.max(reported.current, urls.length - 2);
        if (page !== reported.current) {
          reported.current = page;
          told.current = page >= urls.length - 1;
          onIndexChange(page);
        }
        showEndRef.current();
      });
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: true });
    element.addEventListener("mousedown", onPress);
    element.addEventListener("focusin", onFocus);
    return () => {
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("mousedown", onPress);
      element.removeEventListener("focusin", onFocus);
      cancelAnimationFrame(frame);
    };
  }, [virtualizer, urls.length, onIndexChange, rtl, lookSoon]);

  // A last page can arrive, or come into place, after the reader has turned to it.
  useEffect(() => lookSoon());

  // Most of a screen on or back, landing on a page's edge where that skips nothing. The virtualizer
  // follows its target while pages load; a plain scroll by pixels would be cut short.
  const turn = (direction: "forward" | "back") => {
    const element = container.current;
    if (!element) return;
    moved.current = true;
    way.current = direction === "forward" ? 1 : -1;
    byScroll.current = false;
    const at = Math.abs(element.scrollLeft);
    const to = Math.max(0, at + (direction === "forward" ? 0.8 : -0.8) * element.clientWidth);
    const item = virtualizer.getVirtualItemForOffset(to);
    if (!item) return;
    // On: the page that begins before there. Back: the first that begins after it.
    const index = direction === "forward" || item.start >= to - 1 ? item.index : item.index + 1;
    const start = virtualizer.getOffsetForIndex(index, "start")?.[0] ?? to;
    const onEdge = direction === "forward" ? start > at + 1 : start < at - 1;
    const from = direction === "back" ? placeAt(at) : undefined;
    held.current = {
      ...(onEdge ? { index, part: 0 } : { index: item.index, part: (to - item.start) / item.size }),
      ...(from ? { from } : {}),
    };
    landing.current = true;
    landWhenStill();
    if (onEdge) virtualizer.scrollToIndex(index, { align: "start", behavior: "smooth" });
    else virtualizer.scrollToOffset(to, { behavior: "smooth" });
  };

  // Asked for from outside. One asked for while the viewer is still opening waits until it has.
  const turnRef = useRef(turn);
  turnRef.current = turn;
  const holdRef = useRef(hold);
  holdRef.current = hold;
  const done = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!scroll || height === 0 || done.current === scroll.id) return;
    done.current = scroll.id;
    if (typeof scroll.to !== "number") return turnRef.current(scroll.to);
    // Asked for a page: going on or back to it from here.
    const from = container.current && virtualizer.getVirtualItemForOffset(Math.abs(container.current.scrollLeft));
    // Before the page last reported is back, though it can be past the one at the screen's start edge.
    way.current = scroll.to >= reported.current && scroll.to + 1 > (from?.index ?? 0) ? 1 : -1;
    byScroll.current = false;
    moved.current = true;
    landing.current = false;
    held.current = { index: scroll.to + 1, part: 0 };
    if (container.current) holdRef.current(container.current);
  }, [scroll, height, virtualizer]);

  const items = virtualizer.getVirtualItems();
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: taps are a touch shortcut; every action has a key (see the reader screen)
    // biome-ignore lint/a11y/useKeyWithClickEvents: the reader's keys are handled for the whole screen
    <div
      ref={container}
      dir={rtl ? "rtl" : "ltr"}
      tabIndex={-1}
      className="absolute inset-0 overflow-x-auto overflow-y-hidden overscroll-contain outline-none"
      data-testid="horizontal-viewer"
      onClick={(event) => {
        // A button on a page (trying again) does its own thing: it turns nothing.
        if ((event.target as Element).closest("button, a")) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width;
        if (settings.tapZones === "off" || (x > 1 / 3 && x < 2 / 3)) onMenu();
        else turn(x < 1 / 3 !== rtl ? "back" : "forward");
      }}
    >
      <div className="relative h-full" style={{ width: virtualizer.getTotalSize() }}>
        {(items.length > 0
          ? items
          : [
              { index: 0, start: 0, key: 0 },
              { index: 1, start: 0, key: 1 },
            ]
        ).map((item) => (
          <div
            key={item.key}
            data-index={item.index}
            ref={items.length > 0 ? virtualizer.measureElement : undefined}
            className="absolute top-0 h-full"
            style={{
              [rtl ? "right" : "left"]: 0,
              transform: `translateX(${rtl ? -item.start : item.start}px)`,
              paddingInlineEnd: item.index > 0 && item.index < count - 1 ? settings.pageGap : 0,
            }}
          >
            {item.index === 0 ? (
              <div className="flex h-full w-80 items-center justify-center">{renderStart()}</div>
            ) : item.index === count - 1 ? (
              <div className="flex h-full w-80 items-center justify-center">{renderEnd(goOn)}</div>
            ) : (
              <PageImage
                url={urls[item.index - 1] as string}
                index={item.index - 1}
                fit="height"
                stretch
                eager
                className="h-full w-auto"
                placeholderHeight="100%"
                placeholderWidth={`${pageWidth(item.index - 1, height || 700)}px`}
                onSize={(size) => {
                  if (size.width > 0 && !sizes.current.has(item.index - 1)) sizes.current.set(item.index - 1, size);
                  lookSoon();
                }}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
