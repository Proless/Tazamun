# 0014. History merge: visit union with a deletion watermark

- Status: Accepted; the cap and per-device deletions amended by [0016](0016-history-per-device-deletions.md)
- Date: 2026-11-30

## Context

HIS-2 says a history record merges by a set union of visits, then the cap of 50. HIS-8 says deleting a URL creates a tombstone, and visits after the deletion time create the record again. The engine calls one pure merge function for every pair of payloads (ADR-0003), tombstones included, and devices converge only if that function is commutative, associative and idempotent (REL-6).

A plain tombstone (`{deleted: true, hlc}`) can't do this. Suppose one device merges a deletion with a later visit and gets a live record with only that visit. When it later sees an old copy with visits from before the deletion, nothing in the record says those visits were deleted, so they come back. Another device that saw the old copy first drops them. The devices would disagree for good.

## Decision

`merge.mergeHistory` in `packages/core` treats a record as three things: its visits, a deletion time `clearedAt`, and the other fields (url, title, unknown fields) of the live payload with the largest HLC.

- A tombstone counts as a deletion at the wall time of its HLC.
- `clearedAt` is the later of the two. It is an optional field of the history data (additive, so `history` stays version 1).
- Visits are the union without visits at or before `clearedAt`, deduplicated by (time, device ID, transition), sorted newest first and capped at 50. Duplicates that differ only in unknown fields keep the one with the larger canonical JSON.
- The other fields and `hlc` come from the live payload with the larger HLC. A tie is broken by the canonical JSON of those fields only, because visits and `clearedAt` change with every merge. A tombstone's HLC sets `clearedAt` but never wins the title.
- A live record merged with a deletion stays a live payload with `clearedAt` and possibly no visits. Only two tombstones merge into a tombstone (the later one).

## Consequences

- The merge is a join on a semilattice, so devices converge whatever order they see edits in. Property tests check commutativity, associativity, idempotence and convergence over random orders, with small domains so ties and deletions between visits occur.
- **A live record with no visits is a deleted page.** Search, the popup and the dashboard must hide it. It stays until retention expires it (HIS-7), so a deleted page leaves a small record behind until then.
- Deleting a page locally (HIS-8) can write either a tombstone or a live payload with `clearedAt = now`; the merge treats them the same.
- Visit times come from the browser's clock and `clearedAt` from the deleting device's HLC. A device whose clock is far behind can record a visit that falls before an earlier deletion, and it's dropped. ENG-15 warns about skewed clocks.
- The merged HLC is not always the largest one seen. Only this merge reads a history record's HLC, so nothing else depends on it.
