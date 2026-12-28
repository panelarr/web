# Matching a series without metadata

A series added from a source [without metadata](search.md#series-without-metadata) can be matched
to its catalogue entry later, by admins and users who may fix matches. The server decides
everything (`/works/{work_id}/entry`); the app shows it, on the series page:

- **Match** opens a dialog (loaded on demand): the server's suggestions and a catalogue search,
  then a preview of what matching would do.
- **Possible match**: the first suggestion, with **Not this one**, which the server remembers.
- **Waiting for an admin**, with a way to withdraw.
- **The match it got later**, also when the server made it by itself, with a way to take it back.

## Before anything is confirmed

The preview says whether two series will be joined. A join can't be undone, so it says that, and
which one stays. For somebody who isn't an admin, a case only an admin may decide says that it
may join two series, without the reason (it can tell about other people's limits). An admin sees
the reasons and ticks that they compared before overriding them.

The preview is not refreshed under the reader's eyes: its `revision` goes back with the request,
and when anything changed the server refuses (`match_changed`) and the dialog shows it anew.
After a lost reply the app asks the server what it has instead of guessing.

## Taking a match back

Withdrawing, declining and taking back are the same call to the server. Before withdrawing or
declining, the app reads that the match still waits, so it doesn't take back one that was made
meanwhile. An admin can take a match back after others added the series, and is told what
changes for them. After a join nothing can be taken back.

## Admins' list

Admin → Metadata → Joins lists matches that wait as **Matches waiting for you** (in place) and as
pairs (joins); a side without an entry says "No metadata".
