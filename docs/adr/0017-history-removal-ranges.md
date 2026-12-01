# 0017. History removals are time ranges

- Status: Accepted
- Date: 2026-12-01

## Context

HIS-8 lets the user remove history from Tazamun: a page, or a time range such as "the last hour", for one browser or for all. ADR-0016 keeps one removal time per record (`clearedAt`) and drops every visit at or before it. That works for removing a page, but not for a range: removing the last hour would also drop all of that page's older visits.

A removal can come from any browser or the dashboard, while the record's owner keeps writing new versions. The merge must keep removals whatever order devices see the writes in (REL-6).

## Decision

- A history record keeps the time ranges removed from it, `removed: [{from, to}]` (both ends included), instead of `clearedAt`. Removing a whole page is the range from 0 to the time of removal; a tombstone counts as that range up to its HLC's wall time.
- `merge.mergeHistory` unites the ranges of every version that meets, in a canonical form: sorted, with overlapping and touching ranges joined. Visits in any range are dropped; everything else still comes from the newest version (ADR-0016). A union of ranges is commutative, associative and idempotent, and dropping visits by a union is the same as dropping them range by range, so the merge stays a join. The property tests check it, including over merged versions that share a stamp.
- The owner builds its next version from its own record in the mirror (`merge.withVisits`), which carries the ranges, so visits read again from the browser (the capture, or a new import after history is turned off and on) never come back.
- A record holds at most `MAX_REMOVED_RANGES` (500) ranges. Joined ranges count once, so only removals at separate times add up.
- The merge rebuilds ranges as plain `{from, to}`; a new field on a range would be dropped by older clients and needs a version bump.
- `history` stays at version 2: nothing wrote `clearedAt` before this change.

## Consequences

- "The last hour" removes only the visits in that hour; older and newer visits of the same pages stay.
- ADR-0016 says a removal isn't permanent if history is turned off and on again in that browser. That's wrong: the owner's record keeps the removed ranges, so a fresh import drops those visits again. A removal lasts as long as the record does, which is the retention period after its latest visit or removal (HIS-7).
- Removing all of one browser's history writes every record of that browser. That's one push per record, as with any change.
