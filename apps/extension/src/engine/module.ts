/**
 * The module interface (ENG-1, ADR-0001). A module is everything that is specific to one data
 * type; the engine is everything else. Modules never talk to the network or the crypto layer, and
 * the engine never looks inside `data`.
 */
import type { schema } from '@tazamun/core';

/**
 * MOB-2 (ADR-0012): what a module can do on this browser, from the APIs present. `write`: publish
 * this browser's data and show the others'. `read`: show the others' only. `none`: not available
 * here; the engine leaves the module alone.
 */
export type Capability = 'write' | 'read' | 'none';

/** A decrypted, validated payload of one collection: `{v, deleted, hlc, data?}`. */
export type Payload<Data> = schema.Payload<Data>;

/** One record as the engine and modules see it: decrypted, validated, with its record ID. */
export interface SyncRecord<Data> {
  readonly id: string;
  readonly payload: Payload<Data>;
}

/** A local change found by `detectLocalChanges`. The engine stamps it with the HLC (ENG-7). */
export type LocalChange<Data> =
  | {
      readonly id: string;
      readonly deleted?: false;
      readonly data: Data;
      readonly expiresAt?: string;
    }
  | { readonly id: string; readonly deleted: true };

/** Read access to what the engine last stored for this collection (the "mirror"). */
export interface MirrorView<Data> {
  get(id: string): Promise<SyncRecord<Data> | undefined>;
  all(): Promise<SyncRecord<Data>[]>;
}

export interface DetectContext<Data> {
  readonly mirror: MirrorView<Data>;
  /** The signed-in account, so a module can tell its own saved state from another account's. */
  readonly accountId: string;
  /** This device's ID, which owned-by-one-device modules (tabs) use as their record ID. */
  readonly deviceId: string;
  /**
   * A record ID derived from `input` with the account's ID key (HIS-1): the same input gives the
   * same ID on every device of the account, and the server can't tell what the input was. For
   * modules whose records are keyed by content (history: the normalized URL).
   */
  keyedId(input: string): Promise<string>;
}

export interface SyncModule<Data> {
  /** Collection schema from `@tazamun/core`; its `version` is the module's schema version. */
  readonly collection: schema.AnyCollection;

  /**
   * Diff the browser's state against the mirror and return what changed (rule 4: events only
   * trigger this; they are never the source of truth). Return nothing when nothing changed: an
   * unchanged record must not be re-stamped, or every sync would push.
   */
  detectLocalChanges(ctx: DetectContext<Data>): Promise<LocalChange<Data>[]>;

  /**
   * Optional: called after the changes from the last `detectLocalChanges` are committed to the
   * outbox and mirror (also when there were none). A module that reads the browser from a cursor
   * (history: import window, capture time) moves the cursor here, never in `detectLocalChanges`:
   * if the worker dies in between, the same changes are found again instead of being lost.
   */
  detectCommitted?(): Promise<void>;

  /**
   * Pure merge of the mirror's copy with a record from the server (rule 3: implemented in
   * `packages/core`). Must be commutative, associative and idempotent. If the result differs from
   * `remote`, the engine pushes it back (ENG-8).
   */
  merge(local: Payload<Data> | undefined, remote: Payload<Data>): Payload<Data>;

  /**
   * Bring the browser in line with records that changed through a pull, after merging. Must be
   * idempotent (REL-2): after a crash the engine may apply the same records again. Records owned by
   * other devices (tabs) usually need nothing here; the UI reads the mirror.
   */
  apply(records: SyncRecord<Data>[]): Promise<void>;

  /**
   * Optional: register the browser events that may mean a local change, calling `notify` for
   * each. The background calls it synchronously at its top level (MV3) and then runs
   * `detectLocalChanges` after `debounceMs` of quiet, or after `delayMs` when given (a module
   * working through a backlog, like the history import, asks for its next run sooner).
   */
  watch?(notify: (delayMs?: number) => void): void;
  /**
   * Optional (PRIV-2): the module is being turned off on this device and the user chose to delete
   * this device's data for it from the server. Return the deletions; the engine publishes them.
   */
  retire?(ctx: DetectContext<Data>): Promise<LocalChange<Data>[]>;
  /**
   * Optional (HIS-7): how long the server keeps this module's live records. Called once per run;
   * the returned function gives a record's expiry in ms since the epoch, or undefined for none.
   * The engine sends it with every live record it pushes (local changes, merge results, restores)
   * and removes expired records from the mirror once a day, without pushing anything.
   */
  expiry?(): Promise<(payload: schema.LivePayload<Data>) => number | undefined>;
  /** Debounce for this module's change events; default PUSH_DEBOUNCE_MS (ENG-4). */
  readonly debounceMs?: number;
  /**
   * Optional (MOB-2): what the module can do on this browser, checked on every run (an optional
   * permission can be granted at any time); `write` when absent. With `none` the engine skips the
   * module entirely: no detect, no pull, no apply, no retire, so it never writes or deletes its
   * records here (MOB-6). With `read` the engine runs it as usual; the module publishes nothing of
   * this browser's, but may still publish changes the user starts (removing history, HIS-8).
   */
  capability?(): Capability;
}

/** Any module, for the engine's registry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the engine never touches `data`
export type AnyModule = SyncModule<any>;
