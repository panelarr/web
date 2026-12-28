# Searching the sources

Browse > Sources is how somebody who may add series looks for one the catalogue may not have:
it searches the sources themselves (`GET /search/sources`, `POST /search/sources/{source_id}`,
`GET /search/sources/{source_id}/series`). The tab is there only for them, and only when at least
one source they may use can search; which sources those are is the server's decision.

## Being gentle with sources

Every request costs the source something, and shares its rate limit with downloads, update
checks and readers. So:

- a search starts on Enter or the button, never while typing;
- at most five sources per search (the choice is kept on the device), three requests open at a
  time and one per source (`src/features/sources/search-limit.ts`);
- leaving the page or searching again stops what is running;
- nothing is retried by itself. A busy source (`429`, `source_busy` or `rate_limited`) counts
  down its `Retry-After` before Try again;
- an empty page ends the list, even when the source says there is another;
- results are kept while you open a series and come back.

What a source says is untrusted: it is shown as text, never as HTML.

## Adding

`Add to library` on a series works as it does for admins browsing a source: a clear match with
the catalogue is added at once, otherwise the likely entries are offered. Below them the series
can be added **without metadata** (`without_entry`), also when the catalogue couldn't be asked.

## Series without metadata

Such a work has `unmatched: true` and no `entry_id`. Its page and library card say
"No metadata"; the page shows what its source said (`details`), has no link to a catalogue
entry and asks the catalogue nothing. The server matches clear cases by itself, so the page may
get its entry while it is open. Matching one by hand: [matching.md](matching.md).
