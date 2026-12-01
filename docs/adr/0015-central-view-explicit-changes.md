# 0015. A central view of every browser; changes to a browser are explicit

- Status: Accepted; decisions 4–6 superseded by [0016](0016-browser-centric-view.md)
- Date: 2026-11-30

## Context

Revision 2 of the SRS made Tazamun a sync product: every data type converges across browsers on its own. For tabs and history that was already only partly true. Tabs are published per browser and opened by hand (TAB-6), and synced history lives in Tazamun, never in a browser's own history (ADR-0005). The extension inventory (P5) was always a view with store links.

The exceptions were bookmarks (P4), one tree kept in sync automatically, and history deletions, which were to reach each browser's own history by default (HIS-9). Bookmarks were the riskiest phase by far (ADR-0006): per-field merges, cycle repair, orphans, duplicate matching on first sync, a mass-deletion guard, echo suppression, and conflicts with Chrome Sync and Firefox Sync. All of that serves one behaviour, Tazamun changing a browser without being asked. That is also where users get hurt.

What people with several browsers want first is to **see** everything in one place, and to **act** on it: open this tab here, copy that folder into this browser, delete this page. Silent convergence is a second step that not everyone wants.

## Decision

1. **Tazamun is a central view.** Every connected browser publishes its own tabs, history, bookmarks and extension list. The extension and the dashboard show all of them together, by browser, searchable.
2. **A browser's own data changes only through an action the user starts, in that browser's extension**, e.g. open a tab, copy a bookmark or folder into this browser, make this browser's bookmarks match another's, import an HTML file, restore a snapshot, delete a page from this browser's history. The dashboard can't change a browser: it has no way to reach one, and a command channel was removed with send tab (ADR-0011).
3. **Bookmarks in 1.0:**
   - Each browser publishes its tree, owned by that device like its tabs (last writer wins on the whole record, split into several records so each fits a push request).
   - Changing a browser's bookmarks is explicit: copy a bookmark or folder from another browser, or make this browser match another browser (per root or whole tree, with a preview and a confirmation).
   - A snapshot is taken before every change Tazamun makes, and restoring it undoes the change.
   - There is no bookmark merge, no cycle repair, no first-sync matching and no echo suppression in 1.0.
4. **History deletions are view-only by default.**
   - Deleting a page in Tazamun removes it from Tazamun on every device (HIS-8, with the `clearedAt` watermark of ADR-0014).
   - It removes the page from a browser's own history only when the user asks for that with the deletion; every browser then deletes it when it receives the deletion (HIS-9).
5. **Automatic bookmark sync comes after 1.0, opt-in**, between browsers the user picks. ADR-0006's rules (mirror diff, echo suppression, GUIDs, structural repair, snapshots, deletion guard, first-sync modes) apply to it then. Until then ADR-0006 describes future work, not 1.0.
6. History stays one record per page, merged by visit union (ADR-0013, ADR-0014). Every visit carries its device, so a per-browser view is a filter. Tabs and the extension inventory are unchanged.

## Consequences

- P4 shrinks from about 6–8 weeks to about 3. Q5 (fractional indexing) becomes moot for 1.0. The property-based tree-merge tests of ADR-0006 move with automatic sync.
- Vendor sync is no longer a conflict. Tazamun's changes are ordinary user edits to the browser, and Chrome Sync or Firefox Sync carries them within their family like any other edit. The warning about running both (formerly BMK-14) goes. The bookmark requirements are renumbered BMK-1…11 in SRS 3.5.
- Users who want bookmarks to stay in sync without doing anything keep their current syncer until the opt-in sync exists. P4's exit criterion says so.
- A new rule: Tazamun changes a browser's own data only through an action the user started there, or, after 1.0, an automatic sync the user turned on. CLAUDE.md and CONTRIBUTING.md carry it.
- The sync engine, the protocol and the server don't change. "Sync" now means keeping the central view up to date. Merging is still needed where records are shared (history).
- The marketing changes from "syncs your browsers" to "one place for all your browsers". The tagline already says that.
