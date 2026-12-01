# 0016. Browser-centric view: each browser owns its data, changes are explicit, no automatic sync

- Status: Accepted; removals as time ranges since [0017](0017-history-removal-ranges.md)
- Date: 2026-12-01

## Context

ADR-0015 made Tazamun a central view, but left three things open, and the requirements kept the vocabulary of a sync product:

- **"Sync" meant two things.** Sometimes it meant *a browser sends its data to the server so the others can see it*. Sometimes it meant *browsers are made to match each other*. The SRS used the word about 70 times, and the UI shows *Sync now* and "synced history", while ADR-0015 says automatic sync comes later as an option.
- **History was shared.** Tabs, bookmarks and the extension list each belong to the browser that publishes them. History was one record per page, written by every browser and merged (ADR-0014). That needed a semilattice merge with deletion watermarks, and made every deletion ambiguous: a page removed in one browser doesn't belong to that browser alone.
- **Mirror or archive?** Some requirements treated Tazamun's history as a copy of what each browser has: a removal in the browser reaches Tazamun (HIS-10). Others treated it as a longer-lived archive: retention of a year or forever while Chrome keeps 90 days (HIS-7), and deletions in Tazamun that leave the browser alone (HIS-8).

Automatic bookmark sync after 1.0 (ADR-0006, ADR-0015) would bring back everything ADR-0015 removed: merges, echo suppression, cycle repair, and Tazamun changing browsers without being asked.

## Decision

1. **Tazamun is organized by browser.** The user picks one of their connected browsers and sees each data type it published: tabs, history, bookmarks, extensions. For history, *All browsers* is also a choice, because searching every browser at once is much of its value. The extension list compares browsers in one table, which is its all-browsers view.
2. **Every record has one owner:** the browser that publishes it. Only the owner writes its content, and the newest version wins (by HLC), as for tabs. Nothing is merged across browsers.
3. **History is one record per browser and page.** The record ID is the keyed HMAC of the device ID and the normalized URL, so the server sees neither. The payload holds the URL, the latest title and that browser's newest visits. The all-browsers view groups records by normalized URL on the device (ADR-0013's normalization stays, for grouping). The one shared piece is removal: any of the account's browsers, or the dashboard, may remove a page from Tazamun (point 5). A record therefore keeps the latest removal time (`clearedAt`) when versions meet, and drops visits up to it; everything else is newest-wins. That small merge is commutative, associative and idempotent, and replaces ADR-0014's visit union.
4. **History is an archive, and read-only towards browsers.** A browser's history stays in Tazamun for the retention period (HIS-7) even after the browser itself drops the page. Tazamun never writes to a browser's history: it doesn't add visits, and it doesn't delete any. A page is deleted from a browser's own history in that browser, as usual.
5. **Deletions follow one rule each:**

   | What happens | Effect in Tazamun |
   | ------------ | ----------------- |
   | The user deletes a page in a browser's own history | That browser removes the page from its history in Tazamun (it owns the record) |
   | The browser expires old pages on its own | Nothing; Tazamun's retention applies. A removal counts only for a page this browser visited in the last 30 days, because browsers report their own expiry like a deletion. |
   | The user clears all of a browser's history | That browser asks whether to also remove its history from Tazamun, or keep it |
   | The user removes a page (or a time range) in Tazamun, for one browser or for all | Removed from Tazamun for those browsers. Their own history isn't touched; a later visit publishes the page again, with the new visits only. |

6. **Changes to a browser are explicit actions, started by the user in that browser.**

   | Data | Actions in the browser you're in |
   | ---- | -------------------------------- |
   | Tabs | Open a tab, a window's tabs, or all of a browser's tabs |
   | History | Open a page |
   | Bookmarks | Copy a bookmark or folder here; make this browser's bookmarks match another's (preview, confirmation, snapshot first); import a file; restore a snapshot |
   | Extensions | Open this browser's store page for an extension another browser has, or for its equivalent (EXT-4) |

   The dashboard has no actions on browsers: it can't reach one, and a command channel was removed with send tab (ADR-0011).
7. **No automatic sync.** Tazamun never keeps browsers in step on its own, for bookmarks or anything else. Opt-in automatic bookmark sync is no longer planned. If it's ever wanted, it needs a new ADR.
8. **Vocabulary.** A browser *publishes* its data; the view *updates* when records are pulled. "Sync" isn't used for Tazamun's own behaviour in documentation or the UI (*Update now*, not *Sync now*). Code names such as `SyncEngine` and `SyncModule` may stay; they describe the protocol, not the product.

## Consequences

- **Supersedes** ADR-0006 (automatic bookmark sync isn't planned) and ADR-0014 (history merge). Narrows ADR-0003 (the strategies left are owned records, plus history's removal time), ADR-0005 (no deletions in browsers' history; HIS-9 is removed), ADR-0013 (the record ID now includes the device ID) and ADR-0015 (decisions 4, 5 and 6). ADR-0001's `apply` no longer writes to the browser; it updates the local view, and actions are separate calls.
- The engine, the protocol and the server don't change. The history module is reworked: record IDs, payload and merge. Nothing has been released, so no stored records need a migration.
- **More history records:** one per browser and page instead of one per page. The server sees how many pages each browser has and when they change (it already sees which device writes). PERF-8 is re-measured with PERF-3.
- A page visited in two browsers shows once in the all-browsers view, with both browsers, because grouping happens on the device.
- Deleting from browsers' own history (HIS-9) goes, and so do the echo handling and the `history.deleteUrl` calls it needed. Users who want a page gone from a browser delete it there; Tazamun follows (point 5).
- Removing a page from Tazamun while the browser still has it isn't permanent if history is turned off and on again in that browser: the new import reads the page from the browser's history again. The UI says so.
- Users who want bookmarks kept in sync without doing anything keep floccus or vendor sync. The P4 exit criterion says so.
- Rule 8 in CLAUDE.md and CONTRIBUTING.md becomes: a browser's own data changes only through an action the user starts in that browser.
