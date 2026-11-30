# 0016. History: per-device visit cap and per-device deletions

- Status: Accepted
- Date: 2026-11-30

## Context

HIS-10 says that when a browser's history is cleared, the user chooses whether Tazamun removes *this browser's visits* or *everything*. ADR-0014 merges history by a visit union capped at the 50 newest visits of a page, with deletions as a time watermark (`clearedAt`) that removes every visit up to that time.

Removing only one device's visits can't be added to that merge. A deletion that removes one device's visits can remove a page's newest visits, while visits from other devices were already cut off by the cap. Then the result depends on the order of merges. Suppose dev A's 50 visits fill the cap and dev B has one older visit. A device that merged A's visits with B's before the deletion has lost B's visit to the cap, and ends up with nothing. A device that saw the deletion first keeps B's visit. They never agree again (REL-6). A `clearedAt` watermark has no such problem, because it removes the oldest visits, which the cap removes first anyway.

HIS-9 needs a second piece of data: a deletion can ask every browser to remove the page from its own history too (ADR-0015), and that choice has to travel with the record.

## Decision

- **The cap is per device:** a record keeps the 50 newest visits *of each device* (`MAX_VISITS_PER_DEVICE`), not 50 in total. A per-device deletion removes the newest visits of one device only, which that device's cap would also have removed last, so the merge stays a semilattice join. The schema bounds a record at `MAX_VISIT_ENTRIES` (100 devices' worth, about 400 KB of JSON), far below the 2 MiB request limit.
- **`clearedBy`**, an optional map from device ID to time: visits from that device at or before its time are dropped. The merge keeps the later time per device. `merge.clearHistoryDevice` sets it.
- **`nativeClearedAt`**, optional: the latest deletion that asked to remove the page from every browser's own history (HIS-9). The merge keeps the later time. `merge.clearHistoryPage(…, { fromBrowsers: true })` sets it with `clearedAt`.
- Both fields are additive, so `history` stays version 1. Nothing has been released yet, so no stored records need a migration for the cap.
- **Removing a page in a browser's own history (HIS-10) removes that browser's visits to it**, not the whole page: other browsers still have it in their own history, and the central view (ADR-0015) shows what each browser has. A Tazamun deletion (HIS-8) still removes the page for every browser.

## Consequences

- A page visited in many browsers has a larger record: up to 50 visits per browser instead of 50 in total. Typical accounts have two to five browsers.
- The property tests cover `clearedBy` and `nativeClearedAt` with small domains, and check the cap per device. An example pins the ordering case above.
- `historyExpiry` (HIS-7) counts `clearedBy` times like `clearedAt`, so a record isn't expired before the visits a deletion removed.
- Removing a page from a browser's history no longer deletes it from synced history when another browser also visited it. To remove a page everywhere, the user deletes it in Tazamun.
- Chromium reports pages it expires on its own to extensions like any deletion. The extension counts a removal only if this browser visited the page in the last 30 days, so expiry doesn't remove old pages from synced history, which has its own retention (HIS-7). A deliberate removal of an older page from the browser's history therefore stays in Tazamun until it's deleted there.
