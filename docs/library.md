# The library and its views

The library page shows every work in the user's library, loaded whole (every page of
`GET /library`) and filtered and sorted in the browser (`src/features/library/library-view.ts`).
A library of a few thousand works stays quick this way; filtering on the server would need the
same rules written twice, so it waits until it's needed.

## Keeping it up to date

Reading on another device or in another tab, new chapters, downloads and bookmarks change the
numbers on the cards (`src/api/library-refresh.ts`). The list is several large requests, so
events don't ask for it one by one:

| Event | The library |
|---|---|
| `progress.synced` | when another chapter is opened, or one is finished or marked; not at each page |
| `chapters.new`, `chapter.downloaded`, `bookmarks.changed`, `work.updated` | gathered |
| `import.finished` | gathered |
| `library.changed`, `work.joined` | at once: which works are there changed |

- **Gathered** means one read, 2 s after the events pause and 15 s after the first at the latest.
- Events about a work that isn't in the library are left out.
- While the library page isn't shown, or its tab is hidden, nothing is read: the list is marked
  out of date and read when the page is next shown.
- After the event connection was lost, everything is read again (events aren't replayed).
- A page that is open keeps its cards in their order: new numbers show in place, works that
  are gone or no longer pass the view's filters leave, and works that are new to it come at the
  end. It is sorted afresh for another view, sort or search, and on the next visit.

A read is one `GET /library` for each 200 works, and one `POST /library/matches` for a view
with a condition.

A **condition** (an expression the server works out, see `docs/expressions.md` there) counts as
one of the view's filters: the filter button is coloured and says so, and the sheet's Advanced
part edits and removes it. While it works, nothing else on the page mentions it. A notice above
the works names it only when something is wrong: it can't be used, or it couldn't be worked out,
so the view shows without it or the result may be out of date. A failure that the next tries
put right is waited out without a notice. A view with no works in it says when a condition is
applied, and leads to it.

## Saved views

What the page shows is a **saved view**: a name and a definition (`LibraryViewDefinition` in
the server's spec) with

- filters that keep (`include`) or leave out (`exclude`) works that are unread, started,
  downloaded, bookmarked or have new chapters; absent means either;
- work types and publication statuses (open lists: the sheet offers the values found in the
  library, plus any the view still holds);
- "updated within N days", on `last_updated_at`;
- content ratings (`content_ratings`: safe, suggestive, erotic, pornographic, unknown), see
  below;
- a sort (title, recently added, recently read, latest chapter, **recently updated**, unread or
  total chapters), reversible, and the display (layout and badges).

"Recently updated" is when Panelarr last found a new chapter of the work in a later check
(`last_updated_at`), not the source's upload date ("Latest chapter"), which sources often get
wrong or leave out. Works that never had a chapter found that way come after the others, by
their latest chapter.

Views belong to one user and live on the server (`/me/library-views`), so they follow the user
to every device; `library_views.changed` tells the user's other devices to refetch them. The
server keeps the rules: names unique per user (ignoring case), one default, at least one view,
at most 50. The app shows those rules up front (no Delete on the only view) but relies on the
server's answers.

### Content rating

A view can keep only works with some content ratings, so a user can have a main view without
18+ works and a separate one with them.

- An entry's rating is its work's `content_rating`, which comes from the metadata: the same
  value the user's ceiling is checked against, so a view and the ceiling never disagree about a
  work. Sources' ratings don't count: they rate a whole site, not a series. A work the metadata
  has no rating for is **Unrated** (`unknown`; a work without the field counts as that too).
- 18+ means **erotic** and **pornographic**; suggestive isn't. "Hide 18+" ticks safe,
  suggestive and unrated, so unrated works stay (untick Unrated for a strict view); "Only 18+"
  ticks erotic and pornographic. Both are shown only to users whose ceiling is erotic or higher
  (admins see every rating). Pressed again, a quick pick clears the ratings.
- The sheet offers the ratings up to the user's ceiling, mildest first, then Unrated, each with
  how many works have it. A rating the view still holds above the ceiling (an admin lowered it
  since) is listed with 0, so it can be taken off.
- A view only narrows: the server leaves works above the ceiling out of `GET /library`, and
  views run in the browser over that, so no view can show them. A stored rating above the
  ceiling just matches nothing.
- On the default view without a rating filter, when the library holds 18+ works, the sheet
  suggests hiding 18+ there and keeping a separate view for them.
- It's a library filter, like the others: the catalogue, updates, history and continue reading
  aren't affected.

### Editing

The filter / sort / display sheet edits the view shown. Changes show at once and are saved
about half a second after the last one, so a burst of taps is one request; leaving the page
saves what's pending. A refused save puts the view back as the server has it (a newer change
still waiting stays, and its save carries both). "Duplicate" is the way to try a variant
without changing a view.

An empty view offers "Edit view" and "Show everything". Some views are meant to be empty most
of the time ("New chapters", "Unread, not downloaded"), so "Show everything" saves nothing: it
shows the whole library for now, with a "Back to <view>" button, and ends when another view is
shown, the sheet is opened, or the page is reloaded.

### The URL

- `/?view=<id>` shows a view; `/` the default view. IDs, not names, so a rename doesn't break
  a bookmark. Switching views pushes a history entry, so Back returns to the view before.
- `?q=` is a search on top of the view and is never saved.
- A view that isn't the user's (or no longer exists) shows the default view, with a short
  notice for a link that was never the user's.
- `?only=…` (the filters in the URL before views) is dropped on load, replacing the entry.

### The first view

Users who had the library before views find one view, "Library", made on their first visit
from the sort and display they had (the `library` preference) and no filters. If two devices
do this at once, the second gets `409 name_taken` and fetches the list instead. The view is
only made once the preferences loaded: if they fail, the library shows with the defaults, saves
nothing, and asks again (after 2 s, then less often), as a view made from the defaults would
lose the user's setup for good. The old preference is read, never written again, so an older
app still finds it.

## A work's source order

When several sources list a chapter, the server picks one copy: after preferred language and
source health, the series with the higher priority wins. The Sources tab shows the attached
series in that order and lets those who fix matches change it, by dragging or with buttons.

- The app writes priorities itself, one request per series that changes, and keeps them falling
  by 10 so that most moves need one write. They stay at 0 or above, so a source attached later,
  at 0, never starts above another; it is equal to the last one when that one is at 0 too. The
  app says which sources are equal.
- The server has no call that sets the whole order at once. The app reads the work just before
  writing and applies the move to what it reads, and saves one move at a time (across tabs where
  the browser has Web Locks, which needs https). Two people saving within a moment of each other
  can still mix their orders.
- A chapter with a copy chosen by hand offers to put that copy's source first.
- A downloaded chapter is read from its file even after another copy is chosen. The app says so
  beside the chosen copy and in the reader.

## Leaving the reader

A tap on the reader's back arrow returns to the series. Holding it, or "Library" in the reader's
menu, goes back to the library's history entry, so it opens with its view, search and scroll
place; when there is none below, it opens in the reader's place. Where that entry is, is kept
in the tab's `sessionStorage`, so that a reload in the reader loses neither.
