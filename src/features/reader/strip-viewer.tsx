// SPDX-License-Identifier: GPL-3.0-or-later

import { useQueries, useQueryClient } from "@tanstack/react-query";
import { elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { $api } from "@/api/client";
import { MANUAL } from "@/api/events";
import { pageUrls, samePages } from "@/api/page-lists";
import type { components } from "@/api/schema.gen";
import { serverUrl } from "@/lib/server-url";
import { PageImage } from "./page-image";
import { PageLoader, type WantedPage } from "./page-loader";
import type { ReaderSettings } from "./settings";

type ChapterPages = components["schemas"]["ChapterPages"];
type Size = { width: number; height: number };

/** Bands between chapters, at the very top and at the very bottom. */
export type EdgeKind = "start" | "between" | "end";

type PageItem = { key: string; kind: "page"; seg: number; page: number; ordinal: number };
type Item = PageItem | { key: string; kind: EdgeKind; seg: number };

/** Pages loaded just above the screen (when any are loaded ahead). */
const BEHIND = 2;
/** Items rendered past either edge of the screen; pages further ahead are loaded, not rendered. */
const OVERSCAN = 4;
/** Load the next chapter this many pages before the end. */
const NEXT_AT = 3;
/** Load the previous chapter this many pages after the first one's start: flings up cover pages fast. */
const PREV_AT = 5;
const BAND = 112;
/** How long a smooth scroll of the strip's own is waited for: on a busy device it starts late, or pauses. */
const HEADING_MS = 1000;
/** How long the strip must be still before a deferred correction becomes a scroll position. */
const SETTLE_MS = 150;

/** How far it can be scrolled. */
const roomOf = (element: HTMLElement) => element.scrollHeight - element.clientHeight;

/** The query the reader route uses for a chapter's pages, so a chapter read on is cached. */
export const chapterPagesOptions = (chapterId: string) =>
  $api.queryOptions(
    "get",
    "/chapters/{chapter_id}/pages",
    { params: { path: { chapter_id: chapterId }, query: {} } },
    { staleTime: 5 * 60_000, meta: MANUAL },
  );

/**
 * A long strip: vertical (pages with gaps) or webtoon (no gaps), scrolled natively, so
 * scrolling, flinging and pinch-zoom feel like the platform's. Chapters follow one another:
 * nearing the end loads the next chapter below, nearing the start loads the previous one above
 * (added while the strip is still, so it's there before the reader scrolls up to it), with a
 * small band between them. Only pages near the screen are rendered; the pages on screen and as
 * many past them as the reader asks for (into the next chapter too) are loaded in reading order,
 * a few at a time (see PageLoader), rendered or not.
 */
export function StripViewer({
  first,
  startIndex,
  startOffset = 0,
  onPosition,
  settings,
  onMenu,
  renderEdge,
  onPageSize,
  scroll,
  onStale,
  named,
  takeFocus,
}: {
  first: ChapterPages;
  startIndex: number;
  /** How far into that page to open, in pixels. */
  startOffset?: number | undefined;
  /** Where the reader is: a chapter and a page in it (-1 before its first, its length after its last). */
  onPosition: (chapterId: string, page: number) => void;
  settings: ReaderSettings;
  onMenu: () => void;
  /** A band: the start of the first chapter, between two, or the end of the last one. */
  renderEdge: (kind: EdgeKind, chapter: ChapterPages, next: ChapterPages | undefined) => ReactNode;
  onPageSize?: (chapterId: string, page: number, size: Size) => void;
  /** A scroll asked for from outside: a page of the current chapter, or a screen forward or back. */
  scroll?: { to: number | "forward" | "back"; id: number } | undefined;
  /** A chapter in the strip has other page images now: it has to be built again. */
  onStale: () => void;
  /** The first chapter's copy was asked for by name: it stays, whatever is chosen. */
  named?: boolean;
  /** Asked once, as the strip appears: whether it gets the keyboard. */
  takeFocus?: () => boolean;
}) {
  const queryClient = useQueryClient();
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (takeFocus?.()) container.current?.focus({ preventScroll: true });
  }, [takeFocus]);
  const gap = settings.mode === "webtoon" ? 0 : settings.pageGap;
  const [segments, setSegments] = useState<ChapterPages[]>([first]);
  // A newer list of the chapter being read. With other page images (a replaced file) the strip is
  // built again. With the same ones and another work (joined while open), the chapter only learns
  // its work and neighbours, in place.
  useEffect(() => {
    const shown = segments.find((s) => s.chapter.id === first.chapter.id);
    if (!shown) return;
    if (!samePages(shown, first)) onStale();
    else if (shown.work_id !== first.work_id)
      setSegments((prev) =>
        // The pages stay those on screen: after a first download the newer list has other addresses.
        prev.map((s) => (s.chapter.id === first.chapter.id ? { ...first, origin: s.origin, pages: s.pages } : s)),
      );
  }, [first, segments, onStale]);
  // The other chapters' lists stay watched, as the route watches the one being read: a changed
  // source reaches them too.
  const [kept] = useState(() => (named ? first.chapter.id : undefined));
  const others = segments.filter((s) => s.chapter.id !== first.chapter.id && s.chapter.id !== kept);
  const lists = useQueries({
    queries: others.map((s) => ({ ...chapterPagesOptions(s.chapter.id), refetchOnMount: false })),
  });
  const stale = lists.some(({ data }, i) => {
    const shown = others[i];
    return !!data && !!shown && !samePages(shown, data);
  });
  useEffect(() => {
    if (stale) onStale();
  }, [stale, onStale]);
  const urls = useMemo(() => new Map(segments.map((s) => [s.chapter.id, pageUrls(s)])), [segments]);
  const sizes = useRef(new Map<string, Size>());
  /** Pages loaded ahead: true once loaded, false if they failed. */
  const [loaded, setLoaded] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  // Where the reader is, as the key of the page in the middle of the screen: keys don't move when
  // a chapter is added above (positions in the list would).
  const [current, setCurrent] = useState(
    () => `${first.chapter.id}:${Math.max(0, Math.min(startIndex, first.pages.length - 1))}`,
  );
  /** The reader has moved this strip, in whatever way. Until then nothing is reported: it scrolls to
   * its place by itself, which is no reading. */
  const byHand = useRef(false);
  /** Where the strip last put itself, and how far it could scroll then. A strip found anywhere else
   * was moved by the reader, also where no input says so (a screen reader, switch or voice control). */
  const own = useRef({ top: 0, room: 0 });
  // Opened past the last page, with no chapter after it: it stays at its very end while pages
  // arrive, until the reader moves it.
  const atEnd = useRef(startIndex >= first.pages.length && !first.next_chapter_id);

  const items = useMemo(() => {
    const list: Item[] = [{ key: "start", kind: "start", seg: 0 }];
    let ordinal = 0;
    segments.forEach((segment, seg) => {
      segment.pages.forEach((_, page) => {
        list.push({ key: `${segment.chapter.id}:${page}`, kind: "page", seg, page, ordinal: ordinal++ });
      });
      list.push(
        seg < segments.length - 1
          ? { key: `between:${segment.chapter.id}`, kind: "between", seg }
          : { key: "end", kind: "end", seg },
      );
    });
    return list;
  }, [segments]);
  const pageItems = useMemo(() => items.filter((i): i is PageItem => i.kind === "page"), [items]);
  const pageKeys = useMemo(() => pageItems.map((i) => i.key), [pageItems]);
  const here = items.find((item) => item.key === current);
  const position =
    here?.kind === "page"
      ? { seg: here.seg, page: here.page, ordinal: here.ordinal }
      : { seg: 0, page: 0, ordinal: Math.max(0, pageKeys.indexOf(current)) };

  // Space kept for pages not loaded yet: the shape of this chapter's pages seen so far (or the
  // last page seen anywhere), decided once per page so that only a page arriving changes the
  // layout, and the strip keeps what's on screen in place when that happens above it.
  const ratios = useRef(new Map<string, number>());
  const lastRatio = useRef(1.45);
  const guesses = useRef(new Map<string, number>());
  const ratioOf = (key: string, chapterId: string) => {
    const size = sizes.current.get(key);
    if (size) return size.height / size.width;
    let guess = guesses.current.get(key);
    if (guess === undefined) {
      guess = ratios.current.get(chapterId) ?? lastRatio.current;
      guesses.current.set(key, guess);
    }
    return guess;
  };
  /** A page's natural size, once known: it's then given exactly its space. */
  const record = (item: PageItem, size: Size) => {
    const chapterId = segments[item.seg]?.chapter.id ?? "";
    if (!sizes.current.has(item.key)) sizes.current.set(item.key, size);
    const ratio = size.height / size.width;
    if (!ratios.current.has(chapterId)) ratios.current.set(chapterId, ratio);
    lastRatio.current = ratio;
    onPageSize?.(chapterId, item.page, size);
  };

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const update = () => setWidth(Math.min(element.clientWidth, settings.maxWidth || Number.POSITIVE_INFINITY));
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [settings.maxWidth]);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => container.current,
    getItemKey: (i) => items[i]?.key ?? i,
    estimateSize: (i) => {
      const item = items[i];
      if (item?.kind !== "page") return BAND;
      const chapterId = segments[item.seg]?.chapter.id ?? "";
      // Whole pixels, as each page is sized (see PageImage), so estimates and measures agree.
      return Math.round((width || 360) * ratioOf(item.key, chapterId)) + gap;
    },
    overscan: OVERSCAN,
    scrollToFn: (offset, options, instance) => {
      elementScroll(offset, options, instance);
      if (container.current) own.current.top = container.current.scrollTop;
    },
  });
  // The strip keeps the page being read in place itself (below), not the virtualizer.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;
  // The page being read stays put. Whenever pages around it change size (they load, or a
  // chapter is added above), the strip scrolls by exactly as much as that page moved, before the
  // browser paints. This works the same in every browser (iOS Safari has no scroll anchoring).
  const anchor = useRef<{ key: string; top: number } | undefined>(undefined);
  /** The scroll position the anchor has taken into account. */
  const seen = useRef(0);
  // Open at the page asked for (by its key: the previous chapter may be above it already).
  const started = useRef(false);
  useEffect(() => {
    if (started.current || width === 0) return;
    started.current = true;
    // Past its last page: the band after it, at the bottom of the screen.
    if (startIndex >= first.pages.length) {
      virtualizer.scrollToIndex(items.length - 1, { align: "end" });
      return;
    }
    const index = items.findIndex((item) => item.key === `${first.chapter.id}:${startIndex}`);
    if ((startIndex <= 0 && startOffset === 0) || index < 0) return;
    const start = virtualizer.getOffsetForIndex(index, "start")?.[0] ?? 0;
    if (startOffset === 0) virtualizer.scrollToIndex(index, { align: "start" });
    else virtualizer.scrollToOffset(start + startOffset);
    // That page, at the top of the screen, is the one to keep in place from now: not whatever
    // showed before the scroll, which would pull the strip about while pages arrive.
    anchor.current = { key: `${first.chapter.id}:${startIndex}`, top: -startOffset };
    seen.current = container.current?.scrollTop ?? 0;
  }, [width, startIndex, startOffset, virtualizer, items, first.chapter.id, first.pages.length]);

  /** Sets the scroll position: the strip's own doing, already taken into account. */
  const putAt = useCallback((element: HTMLElement, top: number) => {
    element.scrollTop = top;
    seen.current = element.scrollTop;
    own.current.top = seen.current;
  }, []);
  // The reader's own scrolling moves the page being read with it. Browsers fire "scroll" a frame
  // after the position changed, so this is also checked before every correction: anything that
  // re-renders in between must not pull the page back.
  const account = useCallback(() => {
    const element = container.current;
    if (!element) return;
    const top = element.scrollTop;
    if (top !== seen.current && anchor.current) {
      anchor.current = { ...anchor.current, top: anchor.current.top - (top - seen.current) };
    }
    seen.current = top;
  }, []);
  /** Takes the page in the middle of the screen, where it is now, as the one to keep in place. */
  const pickAnchor = useCallback(() => {
    const element = container.current;
    if (!element) return;
    const box = element.getBoundingClientRect();
    const page = document
      .elementFromPoint?.(box.left + element.clientWidth / 2, box.top + element.clientHeight / 2)
      ?.closest<HTMLElement>("[data-key]");
    if (!page?.dataset.key) return;
    anchor.current = { key: page.dataset.key, top: page.getBoundingClientRect().top - box.top };
    seen.current = element.scrollTop;
  }, []);
  // While the reader touches the strip or it still moves on its own (a fling), setting the
  // scroll position from script stops the fling on iOS. Corrections are made with a transform
  // of the content meanwhile, and folded into the scroll position once the strip has settled,
  // in one step that moves nothing on screen.
  const deferred = useRef({
    shift: 0,
    touching: false,
    last: 0,
    timer: undefined as number | undefined,
    /** Where a smooth scroll of the strip's own is going, until it's there. */
    heading: undefined as number | undefined,
  });
  const busy = useCallback(() => {
    const d = deferred.current;
    const moving = performance.now() - d.last < (d.heading === undefined ? SETTLE_MS : HEADING_MS);
    if (!moving) d.heading = undefined;
    return d.touching || moving;
  }, []);
  const settleLater = useCallback(() => {
    const d = deferred.current;
    window.clearTimeout(d.timer);
    const check = () => {
      const element = container.current;
      const content = element?.firstElementChild as HTMLElement | null | undefined;
      if (!element || !content || d.shift === 0) return;
      if (busy()) {
        d.timer = window.setTimeout(check, SETTLE_MS);
        return;
      }
      content.style.transform = "";
      putAt(element, element.scrollTop + d.shift);
      d.shift = 0;
    };
    d.timer = window.setTimeout(check, SETTLE_MS);
  }, [busy, putAt]);
  const holdAnchor = useCallback(() => {
    const element = container.current;
    account();
    if (element && roomOf(element) !== own.current.room) {
      // Shorter now than where it was scrolled to, the browser moves it to its new end.
      const room = roomOf(element);
      if (room < own.current.room && room - element.scrollTop < 1) own.current.top = element.scrollTop;
      own.current.room = room;
    }
    if (element && atEnd.current && !byHand.current) {
      putAt(element, element.scrollHeight);
      return;
    }
    // Nothing read yet (just opened, not scrolled): what's in the middle now is the page to keep.
    if (!anchor.current) return pickAnchor();
    const kept = anchor.current;
    if (!element || !kept) return;
    const page = [...element.querySelectorAll<HTMLElement>("[data-key]")].find((e) => e.dataset.key === kept.key);
    if (!page) {
      // Not rendered (a chapter was just added above, and the strip renders around where it was
      // scrolled): place it from the layout, then the next pass places it exactly.
      const index = itemsRef.current.findIndex((item) => item.key === kept.key);
      const start = index >= 0 ? virtualizerRef.current.getOffsetForIndex(index, "start")?.[0] : undefined;
      // While the strip moves, setting the position would end the movement: the next pass will.
      if (start === undefined || busy()) return;
      // Placed from the layout: a pending transform no longer applies.
      const d = deferred.current;
      if (d.shift !== 0) {
        (element.firstElementChild as HTMLElement | null)?.style.removeProperty("transform");
        d.shift = 0;
      }
      putAt(element, start - kept.top);
      return;
    }
    const moved = page.getBoundingClientRect().top - element.getBoundingClientRect().top - kept.top;
    if (Math.abs(moved) < 0.5) return;
    // Near either end the browser clamps the scroll position itself when the content's height
    // changes, which a transform would then compensate a second time: correct directly there.
    const room = element.scrollHeight - element.scrollTop - element.clientHeight;
    const nearEnd = element.scrollTop < element.clientHeight || room < element.clientHeight + Math.abs(moved);
    if (busy() && !nearEnd) {
      const d = deferred.current;
      d.shift += moved;
      (element.firstElementChild as HTMLElement | null)?.style.setProperty("transform", `translateY(${-d.shift}px)`);
      settleLater();
      return;
    }
    // The strip's own correction: what's on screen didn't move.
    putAt(element, element.scrollTop + moved);
  }, [account, pickAnchor, busy, settleLater, putAt]);
  useLayoutEffect(holdAnchor);
  useEffect(() => {
    const element = container.current;
    const content = element?.firstElementChild;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(holdAnchor);
    observer.observe(content);
    return () => observer.disconnect();
  }, [holdAnchor]);

  /** Resolves once the reader isn't touching the strip, it doesn't move and no correction is pending. */
  const still = useCallback(
    () =>
      new Promise<void>((resolve) => {
        const check = () => (busy() || deferred.current.shift !== 0 ? window.setTimeout(check, SETTLE_MS) : resolve());
        check();
      }),
    [busy],
  );

  // Reading on: load the next chapter below, or the previous one above.
  const loading = useRef({ next: false, prev: false });
  const load = useCallback(
    async (direction: "next" | "prev") => {
      const edge = direction === "next" ? segments[segments.length - 1] : segments[0];
      const id = direction === "next" ? edge?.next_chapter_id : edge?.prev_chapter_id;
      if (!id || loading.current[direction]) return;
      loading.current[direction] = true;
      try {
        const chapter = await queryClient.fetchQuery(chapterPagesOptions(id));
        if (direction === "next") {
          setSegments((prev) => (prev.some((s) => s.chapter.id === id) ? prev : [...prev, chapter]));
        } else {
          // Added above, everything moves down by the chapter's height and the strip scrolls by as
          // much: done mid-fling, that would stop the fling on iOS (or show the chapter late, as a
          // transform), so it waits for the strip to be still, which it is between flings.
          await still();
          // What's on screen stays where it is (see the anchor below).
          pickAnchor();
          setSegments((prev) => (prev.some((s) => s.chapter.id === id) ? prev : [chapter, ...prev]));
        }
      } catch {
        // Not loaded (offline, gone): the band's button still offers the way on.
      } finally {
        loading.current[direction] = false;
      }
    },
    [segments, queryClient, pickAnchor, still],
  );

  // Report where the reader is, and read on near either end.
  const reported = useRef("");
  const loadRef = useRef(load);
  loadRef.current = load;
  /** For a strip already at its end (all of it on screen, say), where a move on scrolls nothing. */
  const reportUnscrolled = useRef(() => {});
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let frame = 0;
    let lastTop = element.scrollTop;
    const onScroll = () => {
      deferred.current.last = performance.now();
      const { heading } = deferred.current;
      if (heading !== undefined && Math.abs(element.scrollTop - heading) < 2) deferred.current.heading = undefined;
      if (deferred.current.shift !== 0) settleLater();
      // The reader's scrolling, not the strip's own corrections (already taken into account).
      const byReader = element.scrollTop !== seen.current;
      account();
      const top = element.scrollTop;
      // A change of size not seen yet may have moved it (see holdAnchor); any other move is the reader's.
      if (Math.abs(top - own.current.top) >= 1 && roomOf(element) === own.current.room) byHand.current = true;
      // Scrolling up into the first chapter's start: the one before it is wanted.
      if (byReader && top < lastTop && top < element.clientHeight / 2) void loadRef.current("prev");
      lastTop = top;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // What's on screen, in the layout's terms: a deferred correction (a transform) shows the
        // content that much further along.
        const visibleTop = element.scrollTop + deferred.current.shift;
        const atBottom = visibleTop + element.clientHeight >= element.scrollHeight - 4;
        const middle = visibleTop + element.clientHeight / 2;
        // The new anchor: the page in the middle of the screen, where it now is.
        pickAnchor();
        const virtual = atBottom
          ? virtualizer.getVirtualItems().at(-1)
          : virtualizer.getVirtualItems().find((v) => v.start <= middle && v.end > middle);
        const item = virtual ? items[virtual.index] : undefined;
        if (!item) return;
        const segment = segments[item.seg];
        if (!segment) return;
        const page = item.kind === "page" ? item.page : item.kind === "start" ? -1 : segment.pages.length;
        if (item.kind === "page") setCurrent(item.key);
        if (!byHand.current) return;
        const at = `${segment.chapter.id}:${page}`;
        if (at !== reported.current) {
          reported.current = at;
          onPosition(segment.chapter.id, page);
        }
      });
    };
    reportUnscrolled.current = () => {
      if (element.scrollTop + element.clientHeight < element.scrollHeight - 4) return;
      // Only once the last chapter's pages have their real height: until then it may just look that short.
      const last = segments.at(-1);
      if (last?.pages.every((_, page) => sizes.current.has(`${last.chapter.id}:${page}`))) onScroll();
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      element.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [virtualizer, items, segments, onPosition, account, pickAnchor, settleLater]);

  // The reader's own hand on the strip, also where it moves nothing (at its end).
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const move = () => {
      byHand.current = true;
      reportUnscrolled.current();
    };
    const onWheel = (event: WheelEvent) => {
      // With Ctrl it zooms.
      if (!event.ctrlKey) move();
    };
    let touched: number | undefined;
    const onTouchStart = (event: TouchEvent) => {
      touched = event.touches[0]?.clientY;
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      // More than a finger that only rests.
      if (touched !== undefined && y !== undefined && Math.abs(y - touched) > 10) move();
    };
    // The scrollbar, or the middle button's scrolling; and tabbing to a button on a page.
    const onPress = (event: MouseEvent) => {
      if (event.target === element || event.button === 1) move();
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target !== element) move();
    };
    // Arrows scroll natively (the other keys are asked for through `scroll`).
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as Element | null;
      if (["ArrowUp", "ArrowDown"].includes(event.key) && !target?.closest("input, select, [role=dialog], [role=menu]"))
        move();
    };
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: true });
    element.addEventListener("mousedown", onPress);
    element.addEventListener("focusin", onFocus);
    window.addEventListener("keydown", onKey);
    return () => {
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("mousedown", onPress);
      element.removeEventListener("focusin", onFocus);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  // At the very top there's nothing to scroll: a wheel or a pull down asks for the chapter before.
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let startY: number | undefined;
    // At the start: the first chapter's band at, or just above, the top of the screen.
    const atTop = () => element.scrollTop <= BAND + 8;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 && atTop()) void loadRef.current("prev");
    };
    const onTouchStart = (event: TouchEvent) => {
      startY = event.touches[0]?.clientY;
      deferred.current.touching = true;
    };
    const onTouchEnd = () => {
      deferred.current.touching = false;
      deferred.current.last = performance.now();
      settleLater();
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (startY !== undefined && y !== undefined && y - startY > 24 && atTop()) void loadRef.current("prev");
    };
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: true });
    element.addEventListener("touchend", onTouchEnd, { passive: true });
    element.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [settleLater]);

  // Near the end of the last chapter, the next one is loaded below (nothing on screen moves); near
  // the start of the first, the previous one above, before the reader gets there.
  const { seg: currentSeg, page: currentPage } = position;
  // The pages on screen, in reading order (a deferred correction shows the content further along).
  const viewTop = virtualizer.scrollOffset ?? 0;
  const onScreen = virtualizer
    .getVirtualItems()
    .filter(
      (v) =>
        v.end > viewTop + deferred.current.shift &&
        v.start < viewTop + deferred.current.shift + (virtualizer.scrollRect?.height ?? 0),
    )
    .map((v) => items[v.index])
    .filter((item): item is PageItem => item?.kind === "page");
  const firstShown = onScreen[0]?.ordinal ?? position.ordinal;
  const lastShown = onScreen.at(-1)?.ordinal ?? position.ordinal;
  const preload = settings.preload;
  const aheadTo = Math.min(pageItems.length - 1, lastShown + preload);
  useEffect(() => {
    const segment = segments[currentSeg];
    // Near the end of the last chapter, or pages to load ahead run past it.
    const nearEnd = segment && currentSeg === segments.length - 1 && currentPage >= segment.pages.length - NEXT_AT;
    if (nearEnd || lastShown + preload > pageItems.length - 1) void load("next");
    if (currentSeg === 0 && currentPage < PREV_AT) void load("prev");
  }, [currentSeg, currentPage, segments, load, lastShown, preload, pageItems.length]);

  // Load the pages on screen, then those ahead of them, then the ones just above.
  const loaderRef = useRef<PageLoader | undefined>(undefined);
  const onLoadedRef = useRef<(key: string, size: Size | undefined) => void>(() => {});
  onLoadedRef.current = (key, size) => {
    const index = items.findIndex((item) => item.key === key);
    const item = items[index];
    if (item?.kind !== "page") return;
    const ok = !!size && size.width > 0 && size.height > 0;
    if (ok) {
      record(item, size);
      // Its space is exact before it's rendered: it shows at once when the reader gets there.
      if (width > 0) virtualizer.resizeItem(index, Math.round((width * size.height) / size.width) + gap);
    }
    setLoaded((prev) => new Map(prev).set(key, ok));
  };
  useEffect(() => {
    const loader = new PageLoader((key, size) => onLoadedRef.current(key, size));
    loaderRef.current = loader;
    return () => loader.dispose();
  }, []);
  const wanted = useMemo(() => {
    const order: number[] = [];
    for (let o = firstShown; o <= aheadTo; o++) order.push(o);
    if (preload > 0) for (let o = firstShown - 1; o >= Math.max(0, firstShown - BEHIND); o--) order.push(o);
    return order.flatMap((o): WantedPage[] => {
      const item = pageItems[o];
      const url = item && urls.get(segments[item.seg]?.chapter.id ?? "")?.[item.page];
      return item && url ? [{ key: item.key, url: serverUrl(url) ?? url }] : [];
    });
  }, [firstShown, aheadTo, preload, pageItems, segments, urls]);
  useEffect(() => loaderRef.current?.want(wanted), [wanted]);

  /** Most of a screen on or back. */
  const scrollScreen = (direction: 1 | -1, behavior: "smooth" | "auto") => {
    const element = container.current;
    if (!element) return;
    byHand.current = true;
    reportUnscrolled.current();
    // Moving from now on: pages arriving meanwhile must not set the position, which would end it.
    deferred.current.last = performance.now();
    const to = element.scrollTop + direction * element.clientHeight * 0.8;
    const end = Math.max(0, roomOf(element));
    const target = Math.min(Math.max(0, to), end);
    // Until it's there it counts as moving, also before it has started: a correction set meanwhile
    // would end it where it was, and the key or tap would do nothing.
    deferred.current.heading = behavior === "smooth" && target !== element.scrollTop ? target : undefined;
    // Through the virtualizer, so that it stops heading for the page the strip opened at.
    virtualizer.scrollToOffset(to, { behavior });
  };
  const scrollScreenRef = useRef(scrollScreen);
  scrollScreenRef.current = scrollScreen;

  // A scroll asked for from outside, read against the latest strip.
  const latest = useRef({ items, segments, position });
  latest.current = { items, segments, position };
  // One asked for while the strip is still opening waits until it has. One asked for before the strip
  // was there (the reader was still opening) happens at once: a smooth scroll takes a while to start,
  // and the first correction for a page arriving meanwhile would end it where it was.
  const early = useRef(scroll?.id);
  const done = useRef<number | undefined>(undefined);
  useEffect(() => {
    const element = container.current;
    if (!scroll || !element || width === 0 || done.current === scroll.id) return;
    done.current = scroll.id;
    byHand.current = true;
    if (typeof scroll.to === "number") {
      const { items, segments, position } = latest.current;
      const chapter = segments[position.seg]?.chapter.id;
      const index = items.findIndex((item) => item.key === `${chapter}:${scroll.to}`);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: "start" });
    } else scrollScreenRef.current(scroll.to === "forward" ? 1 : -1, scroll.id === early.current ? "auto" : "smooth");
  }, [scroll, width, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const shown =
    virtualItems.length > 0
      ? virtualItems
      : items.slice(0, 2).map((item, index) => ({ index, start: 0, key: item.key }));
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: taps are a touch shortcut; every action has a key (see the reader screen)
    // biome-ignore lint/a11y/useKeyWithClickEvents: the reader's keys are handled for the whole screen
    <div
      ref={container}
      tabIndex={-1}
      // The strip keeps the page on screen in place itself (iOS Safari has no scroll anchoring),
      // so the browser's own anchoring is off rather than adding a second correction.
      className="absolute inset-0 overflow-y-auto overscroll-contain outline-none [overflow-anchor:none]"
      data-testid="strip-viewer"
      onClick={(event) => {
        // A button on a page (trying again) does its own thing: it turns nothing.
        if ((event.target as Element).closest("button, a")) return;
        // Top third back a screen, bottom third forward, the middle the menu.
        const rect = event.currentTarget.getBoundingClientRect();
        const y = (event.clientY - rect.top) / rect.height;
        if (settings.tapZones === "off" || (y > 1 / 3 && y < 2 / 3)) onMenu();
        else scrollScreen(y < 1 / 3 ? -1 : 1, "smooth");
      }}
    >
      <div className="relative mx-auto" style={{ height: virtualizer.getTotalSize(), width: width || "100%" }}>
        {shown.map((virtual) => {
          const item = items[virtual.index];
          if (!item) return null;
          const segment = segments[item.seg] as ChapterPages;
          return (
            <div
              key={virtual.key}
              data-index={virtual.index}
              data-key={virtual.key}
              ref={virtualItems.length > 0 ? virtualizer.measureElement : undefined}
              className="absolute top-0 left-0 w-full"
              style={{
                transform: `translateY(${virtual.start}px)`,
                paddingBottom: item.kind === "page" ? gap : 0,
              }}
            >
              {item.kind === "page" ? (
                <PageImage
                  url={urls.get(segment.chapter.id)?.[item.page] as string}
                  index={item.page}
                  fit="width"
                  stretch
                  eager
                  hold={!loaded.has(item.key)}
                  failed={loaded.get(item.key) === false}
                  known={sizes.current.has(item.key)}
                  exactWidth={width || undefined}
                  size={sizes.current.get(item.key)}
                  className="items-start"
                  placeholderHeight={`${Math.round((width || 360) * ratioOf(item.key, segment.chapter.id))}px`}
                  onSize={(size) => record(item, size)}
                />
              ) : (
                renderEdge(item.kind, segment, segments[item.seg + 1])
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
