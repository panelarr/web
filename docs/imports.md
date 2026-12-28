# Importing from another app

Settings → Import brings a user's library and reading into their own Panelarr account, from a
backup file made in Suwayomi or Mihon (`.tachibk`) or from a list of titles. The server keeps the
parsed series and matches each one against the catalogue and Panelarr's sources (`/me/imports`,
tag `imports` in the server's spec). The app only shows what the server decided. A list's entries
are called "titles" on the page, and nothing about a list speaks of a backup.

## Upload

The upload area takes one file (picked or dropped) and sends it as the multipart field `file`.
It has no `accept` filter: phones grey out files whose type they don't know, and backups have an
extension of their own. Files over 64 MiB are refused before sending, as the server would refuse
them anyway (`413 too_large`). The other answers:

| Answer | Shown |
|---|---|
| `202` | the new import's page, while it is matched |
| `200` | the earlier import of the same file, with a note saying so |
| `422 bad_backup` | "That file isn't a backup Panelarr can read", with the server's reason |
| `409 import_running` | that an import is already running, with a link to it |
| `409 too_many_imports` | the server's message (it names the cap), and to delete an old import first |
| `429 busy` | that the server is busy, counting down `Retry-After`, then Try again |

## Lists

A second upload area takes a list as a JSON file (`POST /me/imports/lists/upload`); it is
answered like a backup, except that a file the server can't take gives `422 bad_list` and the
page names each wrong field. A list can also be built through the API (by another app, or an
assistant): until it is previewed it is a **draft**, which shows its titles and **Preview list**.

A list whose matching was cancelled or failed shows **Preview again**. Until then its matched
titles can only be skipped (`409 import_preview_unfinished`).

Each import says what it is and how it arrived (`format` and `origin`): "List · From an
assistant". Older imports have no `origin`.

## Preview

`/settings/imports/$importId` shows one import, all of it from the server, so a reload or
another device shows the same:

- **Matching:** while the import is `previewing`, a progress bar fed by `import.progress`
  events (patched into the cached import in place). `import.finished` refetches the import and
  its series.
- **Totals:** series, chapters read, bookmarks and chapters in progress, and what the backup
  holds that isn't imported (series outside its library, tracker links).
- **Package hints:** when a plugin offers a package that would provide missing sources. Admins
  get a link to that package in the plugin's Extensions tab; everyone else is told to ask an
  admin.
- **Categories:** not imported yet; the note says how many there are.
- **Tabs by outcome** (Ready, Already in library, Needs a choice, Not found, Source missing,
  Not allowed), the selected one in the URL (`?outcome=`); a list has no Source missing. Each is
  shown a page of 25 at a time (**Previous**, **Next**), so an import of thousands builds no more
  rows than that.
- **A row** of a backup names its source and chapters read; a row of a list shows the hints it
  gave (authors, year, type, other titles, IDs), "Read up to N", the last-read date and, when the
  work is known, the highest chapter found. A number above that one gets a warning.
- **Delete:** removes the import and its rows; what it already imported stays. When reading still
  waits for chapters, the question says for how many titles it is given up.

## Apply

A finished preview has **Apply import**, which asks first: deleting the import later doesn't
take out what it brought in (Remove and Mark unread do).

Assistants and other devices change imports without an event, so the question reads the import
when it opens and every few seconds while it is open. Its numbers leave out skipped titles
(`outcomes[].skipped`). `POST …/apply` sends the `revision` of the numbers on screen: when the
import changed since, the server applies nothing (`409 import_changed`), and the page reads it
again, shows the new numbers and asks again. It never retries by itself. **Resume** sends the
revision too. `POST …/apply` answers with the import
`applying`; from then on it works like matching:

- **Progress:** a bar fed by `import.progress` (series applied out of all of them), the same
  patch in place as the preview's, so a reload or another device shows where it is.
  `import.finished` refetches the import, its series and the list.
- **Cancel import** (`POST …/cancel`) stops matching or applying between series. What was
  applied stays applied. `409 import_not_running` means it stopped meanwhile: the page refetches.
- **Resume:** an import cancelled or failed after its preview finished shows **Resume import**,
  which applies it again; the server goes on with the series it hasn't applied. One cancelled
  while matching has nothing to apply (its series are still `pending`), so it has no button.
- No event tells of an import removed elsewhere, so a running one is also read every few
  seconds, and the page says when it is gone.
- `409 import_running` says another import runs, with a link to it; `409 import_state` shows the
  server's reason.

## Report

Once apply has gone through any series, the page adds the report above the totals: how many
series were **Imported**, **Already imported** (nothing left to change: the backup was applied
before) and **Skipped** (`Import.results`). When apply capped last-read times that were in the
future, a note says how many (`summary.clamped_times`).

The tabs stay those of the preview. Each series also shows its `result`, how many chapters were
placed, how many wait for their chapters (`pending`: a newly attached series is checked first)
and how many couldn't be placed, and the server's `message` (for example that the backup's
series wasn't attached because the account may not add works or fix matches, or that another
series on the source was kept). A row whose work apply added to the library says so.

For lists the report also counts chapter dates that were left out (`summary.dropped_dates`).
While applied reading waits for chapters (`Import.waiting`), a note says how much.

## Choosing the work of a series

In **Needs a choice** and **Not found**, answers are picked on the rows themselves: a candidate
(with its year, type and "In library"), Skip, or Decide later. For a list, **Match again**
(`POST …/rematch`) matches the tab's titles once more; apply again to import what it found.
Titles chosen or skipped on the server stay as they are.

A backup has **Match again** under Needs a choice too, for the series left open because their
source didn't answer: the tab says how many (`Import.source_unanswered`), and only those are
asked about. While the import is previewing or applying the count can be above zero, but
matching again is refused then, so it isn't offered.

**Before apply** each answer is saved as it is picked (`POST …/items/{idx}/resolve`), and the
row says Saving, Saved, or why it wasn't, with **Try again**. The row stays on screen until the
tab or page is left, so another pick can replace the answer. The server only takes another work
for a title that was skipped, so a change skips and then chooses. A series that goes to a work
without metadata takes an entry in one call, and a refused one leaves it as it was.

### A busy source

After apply a choice reads the series at its source, which may have no turn for it
(`source_busy`, for one choice or for some of many). That isn't a refusal, so the app sends those
again by itself (`RESEND` in `answers.ts`): after 3, 6, 12 and 24 seconds, or longer when
`Retry-After` says so, with the bar showing how many are left and **Stop**. A round in which some
got through starts the waits again; after four in a row without any, or after **Stop**, what is
left says why, and **Try again** sends it at once. It goes on while you look at other pages, and
ends on sign-out or reload. After **Stop** the bar says Stopping until the call under way is
back. A source that didn't answer (`source_failed`) isn't retried by itself.

## Imported without the source

When a source didn't answer while applying, the series is imported without it. The import counts
these (`without_source`), and the page says how many right under the report, with **Show which**
(read only then) and **Ask the sources again** (`POST …/attach`). That runs as `applying` over
those series only, so the page calls it asking, offers **Stop asking** and no resume, and counts
just the series it asks for. Afterwards it says how many no longer wait and how many still do. It
is not **Match again**: that is about which work a series is, before apply; this is about the
source of series that are in the library already. Lists name no sources and show none of it. Asking refused because it already runs (started in
another tab) says so.

**After apply** choosing adds the work to the library at once, so picks wait in a bar that says
so and how many: **Add N titles to library** (`POST …/items/resolve`, 100 a call).

Answers the server doesn't have are kept for as long as the app runs (`answers.ts`), across
tabs and pages; a reload warns, leaving the import, matching again or signing out asks first,
and the apply question says they aren't part of it.

A save whose reply is lost (no answer, a server or gateway error, or `409 import_item_state`)
may have been taken. The page then reads the title again and goes on from what the server has:
the row says Saved if that is what was picked, and why not otherwise, and the next pick is saved
on top. If reading fails too, the row says it couldn't tell, the next save reads first, and the
apply question says the answer may or may not be part of it. It reads again when it opens. A call that would have added the series says it may be in the
library, and a later change that finds it there says so.

**Ready**, **Already in library** and **Source missing** rows show the work they go to (cover,
authors, year, type, from the catalogue). Until applied they have **Change** and **Don't
import**; a skipped one can be imported after all.

**Choose** and **Change** open a dialog with the server's candidates and a search of the
catalogue (the same as adding a work from Browse, `useCatalogSearch`), starting from the
series' title. Picking one sends `{entry_id}`; series that weren't applied can be skipped
instead (`{skip: true}`). `422 not_allowed` shows its reason in the dialog.

## Mocks

The mock server (`src/mocks/imports.ts`) can't read a backup: any gzip file is a backup holding
the same made-up library of 42 series, spread over every outcome, matched 12 series a second
and applied 5 a second in the browser (slow enough to cancel). Applying adds the series' works
to the library; a series some earlier import of the same user applied comes back
`already_imported`, even after that import was deleted. An uploaded list is read for real, and
its titles get outcomes by their position, so a list of any size can be tried. A user keeps at most 20 imports. In component tests jsdom's files lose their bytes on the way through Node's
fetch, so the tests hand the file's bytes to the mock's `receiveBackup` themselves.
