/**
 * Maintenance scans over the whole store — docs/data-model.md I-1 and §11, and
 * odd/tasks/sync-failure-diagnosis.md T3.
 *
 * Two things live here and they are opposite in kind, so the difference is stated first:
 *
 * - **`scanOrphans` counts and reports.** It never repairs and never deletes (Q-5): a row
 *   the owner did not create on purpose is still evidence, and a bug that this scan hides
 *   is a bug that ships.
 * - **`repairChildRows` writes.** It is the one exception, and it exists because a legacy
 *   `exerciseSessions` row is not a mystery: an older build stored it without the two
 *   columns it denormalises — `sessionId`, `sessionDate` — and the store still holds both
 *   facts elsewhere. The row was never a defect of the owner's data, only of a column that
 *   was added later. Leaving it alone keeps the account card red forever (L6 of the task),
 *   so it is put back together here, from what the device actually has.
 *
 * The rules of that repair, and each one is a way it could go wrong:
 *
 * 1. **Nothing is invented.** `sessionId` comes from a `sets` row that already carries it
 *    and whose `exerciseSessionId` is this row's id; `session_date` comes from the parent
 *    session's own `scheduledDate`. No set and no parent means no repair, and then the row
 *    is *not* touched (S8).
 * 2. **It goes through the stamped write.** `writeStamped` reads the stored row inside the
 *    transaction, counts its `rev` and appends its op there, so a repaired row is queued
 *    exactly once and a second pass finds it whole (S7, S9).
 * 3. **A row it cannot repair leaves the queue.** Sending it would be the not-null
 *    violation of L3; keeping it queued would burn an attempt on every pass and keep the
 *    card in error. It stays in the store, unnamed nowhere: the report carries the one
 *    sentence that says which row and why (S8).
 * 4. **A healthy store is not touched at all** — no write, no op (S10). A tombstone is
 *    skipped too: it is already deleted remotely, and rewriting it would resurrect it.
 * 5. **Its children leave the queue with it** (S11, L7). A `sets` row is refused by
 *    `sets_exercise_session_fkey` when the exercise session it names never reached the
 *    cloud, and the per-batch withholding guard cannot see that parent at all: it is not
 *    in the batch *or* in the offer. So every set whose `exerciseSessionId` is a row this
 *    pass could not repair is taken out of the queue too, named one sentence per row, and
 *    kept in the store. Only from an *unrecoverable* parent: a repaired one carries its
 *    children to the cloud, and they keep their place.
 * 6. **A child is never offered for a parent the account will not have** (S14, S15, L9).
 *    Rules 3 and 5 only see the rows *this repair* had to look at, and it looks at rows
 *    that are missing a field. A child whose own columns are perfect but whose parent is
 *    absent from the store, or present only as a tombstone, was never examined — and the
 *    cloud answered `sets_exercise_session_fkey` for it (L8). So the queued children are
 *    resolved against the store, one read per queued row, before the push offers any of
 *    them. That scan is why `repairChildRows` runs before the offer rather than beside it.
 * 7. **A parent out of retries is offered again when a queued child still needs it**
 *    (S18-S20, L11). The queue stops offering an op after `attempts` reaches the cap, and
 *    a row that needed no repair kept its spent op through the earlier rounds — so the
 *    parent was neither repaired (it was whole) nor offered, and its child went out alone
 *    into the foreign key (L10). Here the parent is written again through the same stamped
 *    path, which is what gives it a new `rev` and an op with `attempts: 0`; dependency
 *    order then sends it before the child. It is bounded on purpose: only a parent whose
 *    last error names a constraint this device repairs (`not-null`, `foreign key`) is
 *    offered again, at most once per pass. A parent the cloud refused for any other
 *    reason is left exactly as it is — otherwise the restamp would be an infinite retry.
 */

import { DEFAULT_MAX_ATTEMPTS, type SyncTable } from '../cloud/types';

import { OUTBOX_OP_PREFIX } from './constants';
import type { Database } from './db';
import { isTombstone } from './mappers';
import type { ChildRowDefect, ChildRowRepairReport, OrphanReport } from './port';
import type { ExerciseSessionRow, SetRecordRow, StoreName, SyncMeta } from './records';
import { keyedStore, tableTarget, writeStamped, type RowSyncDeps, type WriteTx } from './sync';

const SCAN_STORES = ['sets', 'exerciseSessions', 'sessions', 'planItems', 'planDays'] as const;

export async function scanOrphans(database: Database): Promise<OrphanReport> {
  return database.read(SCAN_STORES, async (tx) => {
    const exerciseSessionIds = new Set<string>(
      await tx.objectStore('exerciseSessions').getAllKeys(),
    );
    const sessionIds = new Set<string>(await tx.objectStore('sessions').getAllKeys());
    const planDayIds = new Set<string>(await tx.objectStore('planDays').getAllKeys());

    const setRows = await tx.objectStore('sets').getAll();
    const exerciseRows = await tx.objectStore('exerciseSessions').getAll();
    const planItemRows = await tx.objectStore('planItems').getAll();

    return {
      setsWithoutExerciseSession: setRows.filter(
        (row) => !exerciseSessionIds.has(row.exerciseSessionId),
      ).length,
      exerciseSessionsWithoutSession: exerciseRows.filter((row) => !sessionIds.has(row.sessionId))
        .length,
      planItemsWithoutPlanDay: planItemRows.filter((row) => !planDayIds.has(row.planDayId)).length,
    };
  });
}

/* ------------------------------------------------------- the child-row repair */

/** The table the repair is about. One table, because it is the one that lost the link. */
const TABLE: SyncTable = 'session_exercises';

/** The table whose rows hang from it, and follow it out of the queue when it cannot go. */
const CHILD: SyncTable = 'sets';

/** The stores the repair reads and writes: the child, both parents, and the queue. */
const REPAIR_STORES: readonly StoreName[] = ['exerciseSessions', 'sets', 'sessions', 'meta'];

/**
 * S7-S17: repairs the legacy `exerciseSessions` rows and takes out of the queue every
 * child row whose parent this account will never have, in one transaction, and answers
 * with what it did. `sync` supplies the queue sink and the instant, so the write is
 * stamped and queued exactly like any other (see the file header for the rules).
 *
 * The queue is read once, first: it is the list of rows the push is about to offer, so it
 * is also the list the scan has to resolve (S14, S15).
 */
export async function repairChildRows(
  database: Database,
  sync: RowSyncDeps,
): Promise<ChildRowRepairReport> {
  return database.write(REPAIR_STORES, async (tx) => {
    const repaired: string[] = [];
    const unrecoverable: ChildRowDefect[] = [];
    /** The `table:rowId` of every op this pass dequeued, so nothing is named twice. */
    const removed = new Set<string>();

    const queued = await queuedOps(tx);
    const exerciseSessions = await tx.objectStore('exerciseSessions').getAll();
    const legacy = exerciseSessions.filter(needsRepair);
    // A parent store is read only when something can ask about it: `sets` for a row that
    // is missing its link, `sessions` for a legacy row or for a queued exercise session.
    const sessions =
      legacy.length > 0 || queued.some((op) => op.table === TABLE)
        ? await tx.objectStore('sessions').getAll()
        : [];

    if (legacy.length > 0) {
      const sets = await tx.objectStore('sets').getAll();

      for (const row of legacy) {
        // The parent is the data (L6): a set carries `sessionId`, and the parent session
        // carries the `scheduledDate` the child mirrors.
        const sessionId = isBlank(row.sessionId) ? sessionIdOf(row.id, sets) : row.sessionId;
        const parent =
          sessionId === null
            ? undefined
            : sessions.find((entry) => entry.id === sessionId);
        const sessionDate = isBlank(row.sessionDate) ? parent?.scheduledDate : row.sessionDate;

        if (sessionId === null || sessionDate === undefined || isBlank(sessionDate)) {
          // S8: not invented and not silently dropped. The row stays; its op does not, so
          // no pass spends an attempt on it, and the pass that took it out of the offer is
          // the one that names it. Once it is out, there is nothing left to withhold — a
          // card that stayed red over a row nobody is sending again would be the dead end
          // this repair exists to end (L6).
          //
          // S11: the sets that hang from this row are taken out of the queue in the same
          // pass and in the same scan. Sending one would ask the cloud to accept a child
          // whose parent this device cannot express, and the answer is
          // `sets_exercise_session_fkey` (L7) — a rejection about nothing the owner can
          // fix.
          const children = sets.filter((set) => set.exerciseSessionId === row.id);
          const gone = await dequeueRows(
            tx,
            queued,
            new Set([
              `${TABLE}:${row.id}`,
              ...children.map((set) => `${CHILD}:${set.id}`),
            ]),
            removed,
          );
          if (gone.has(`${TABLE}:${row.id}`)) {
            unrecoverable.push({
              table: TABLE,
              rowId: row.id,
              message: unrecoverableMessage(row.id, sessionId),
            });
          }
          for (const set of children) {
            if (!gone.has(`${CHILD}:${set.id}`)) continue;
            unrecoverable.push({
              table: CHILD,
              rowId: set.id,
              message: cascadedMessage(set.id, row.id),
            });
          }
          continue;
        }

        await writeStamped({
          ...sync,
          tx,
          table: TABLE,
          key: row.id,
          row: { ...row, sessionId, sessionDate },
        });
        repaired.push(row.id);
      }
    }

    // S14/S15: what the repair could not see, resolved against the store it is about to
    // leave. After the repair, so a row it just wrote is judged on its new shape.
    const parents = new Map<StoreName, ParentState>([
      ['exerciseSessions', parentStateOf(exerciseSessions)],
      ['sessions', parentStateOf(sessions)],
    ]);

    await withholdUnsendableChildren(tx, { queued, removed, unrecoverable, parents });

    // S18: what the withhold could not fix — a parent that is here and whole, with an op
    // that has no attempt left — gets a fresh offer, unless it was withheld above.
    await restampExhaustedParents(tx, { queued, removed, parents, sync });

    return { repaired, unrecoverable };
  });
}

/**
 * Whether this row is one an older build left without its links. A tombstone is not: it is
 * already deleted on the account, and rewriting it would clear a deletion by accident.
 */
function needsRepair(row: ExerciseSessionRow): boolean {
  if (isTombstone(row)) return false;
  return isBlank(row.sessionId) || isBlank(row.sessionDate);
}

/** The `sessionId` of any set that belongs to this exercise session, or `null`. */
function sessionIdOf(exerciseSessionId: string, sets: readonly SetRecordRow[]): string | null {
  for (const row of sets) {
    if (row.exerciseSessionId !== exerciseSessionId) continue;
    if (!isBlank(row.sessionId)) return row.sessionId;
  }
  return null;
}

/** Absent, `null` and `''` are all "this row holds no value here". */
function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * Why this row could not be put back together, naming it. One sentence, in this device's
 * own words: the row was never sent, so nothing about it is a cloud rejection.
 */
function unrecoverableMessage(rowId: string, sessionId: string | null): string {
  return sessionId === null
    ? `${rowId} has no sessionId and no stored set says which session it belongs to: not queued`
    : `${rowId} has no sessionDate and its session is not stored here: not queued`;
}

/**
 * Why a set went out of the queue with its parent: the same local vocabulary, and one
 * sentence for this row. It was never sent, so nothing about it is a cloud rejection.
 */
function cascadedMessage(rowId: string, parentId: string): string {
  return `${rowId} belongs to ${parentId}, which this device cannot send: not queued`;
}

/**
 * Removes every queued op of these rows, inside the repair's own transaction, and answers
 * which of them had one — `table:rowId`. Only the ops of *these* rows: a table keeps
 * syncing, and one row this device cannot express is not a reason to hold back the rest of
 * it (S8).
 *
 * The queue is read once for the whole pass and passed in, so a parent and every set that
 * hangs from it cost no more reading than the single row did before the cascade existed
 * (S11). `removed` is the pass's ledger of ops already dequeued, so a row a cascade took
 * out is never dequeued and named a second time by the scan below (S17).
 */
async function dequeueRows(
  tx: WriteTx,
  queued: readonly QueuedOp[],
  wanted: ReadonlySet<string>,
  removed: Set<string>,
): Promise<ReadonlySet<string>> {
  const gone = new Set<string>();
  if (wanted.size === 0) return gone;
  const meta = keyedStore(tx.objectStore('meta'));
  for (const op of queued) {
    const id = `${op.table}:${op.rowId}`;
    if (!wanted.has(id) || removed.has(id)) continue;
    await meta.delete(op.key);
    removed.add(id);
    gone.add(id);
  }
  return gone;
}

/* -------------------------------------- the children of a parent this account won't have */

/** One queued op, as the scan that dequeues rows needs it: the key it lives under. */
interface QueuedOp {
  readonly key: string;
  readonly table: SyncTable;
  readonly rowId: string;
  /** What the queue has already spent on this op, and the cloud's last word on it. */
  readonly attempts: number;
  readonly lastError: string | null;
}

/** Every op the queue holds, read once per pass. */
async function queuedOps(tx: WriteTx): Promise<readonly QueuedOp[]> {
  const ops: QueuedOp[] = [];
  for (const raw of await keyedStore(tx.objectStore('meta')).getAll()) {
    const op = queuedOpOf(raw);
    if (op !== null) ops.push(op);
  }
  return ops;
}

/**
 * One parent link a mirrored child row carries, and the store that must hold its parent —
 * the two pairs `docs/cloud-sync.md` mirrors as foreign keys (S14, S15). Both are the same
 * rule, so they are written once instead of in two copies of the loop.
 */
interface ChildLink {
  readonly table: SyncTable;
  /** The table whose offer this child depends on. */
  readonly parentTable: SyncTable;
  /** The stored field that names the parent. */
  readonly field: string;
  readonly parentStore: StoreName;
}

const CHILD_LINKS: readonly ChildLink[] = [
  // `sets_exercise_session_fkey` (L7, L8) — the rejection the owner still sees.
  {
    table: 'sets',
    parentTable: 'session_exercises',
    field: 'exerciseSessionId',
    parentStore: 'exerciseSessions',
  },
  // `session_exercises_session_fkey` — the next table that would repeat it (S15).
  {
    table: 'session_exercises',
    parentTable: 'sessions',
    field: 'sessionId',
    parentStore: 'sessions',
  },
];

/** Which ids a parent store holds, which of them are tombstones, and their rows. */
interface ParentState {
  readonly live: ReadonlySet<string>;
  readonly deleted: ReadonlySet<string>;
  /**
   * The stored row of every live id. A restamp rewrites exactly what is here, so it never
   * has to read the same parent twice: the scan already read the whole store.
   */
  readonly stored: ReadonlyMap<string, Record<string, unknown>>;
}

function parentStateOf(rows: readonly unknown[]): ParentState {
  const live = new Set<string>();
  const deleted = new Set<string>();
  const stored = new Map<string, Record<string, unknown>>();
  for (const raw of rows) {
    const row = raw as { readonly id?: unknown; readonly sync?: SyncMeta };
    if (typeof row.id !== 'string') continue;
    if (isTombstone(row)) {
      deleted.add(row.id);
      continue;
    }
    live.add(row.id);
    stored.set(row.id, raw as Record<string, unknown>);
  }
  return { live, deleted, stored };
}

/** The parent id a stored child row names, or `null` when it names none. */
function parentIdOf(raw: unknown, field: string): string | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = (raw as Record<string, unknown>)[field];
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * S14-S17: takes out of the queue every child row whose parent the account will never
 * have — a parent this store does not hold, or holds only as a tombstone — and names it in
 * one local sentence.
 *
 * Why this scan exists at all: the repair above only looks at rows that are missing a
 * field, and a tombstone is never one of them. A `sets` row whose own two columns are
 * perfect, pointing at an exercise session an older build never stored or a pull wrote
 * deleted, was therefore offered to a cloud that answered `sets_exercise_session_fkey`
 * (L8, L9) — the residual T4 could not reach.
 *
 * The cost is the queue, not the store: one read of `meta` per pass and one keyed read per
 * queued child, so the scan is bounded by the rows about to be sent. Only queue entries
 * are removed — no row is deleted, rewritten or re-stamped — so a child whose parent is
 * healthy is not touched (S16), and a run that has nothing to drain the day after writes
 * nothing either.
 */
async function withholdUnsendableChildren(
  tx: WriteTx,
  input: {
    readonly queued: readonly QueuedOp[];
    readonly removed: Set<string>;
    readonly unrecoverable: ChildRowDefect[];
    readonly parents: ReadonlyMap<StoreName, ParentState>;
  },
): Promise<void> {
  const { queued, removed, unrecoverable, parents } = input;
  if (queued.length === 0) return;

  for (const link of CHILD_LINKS) {
    const pending = queued.filter((op) => op.table === link.table);
    if (pending.length === 0) continue;
    const state = parents.get(link.parentStore);
    if (state === undefined) continue;
    const children = keyedStore(tx.objectStore(tableTarget(link.table).store));

    for (const op of pending) {
      if (removed.has(`${op.table}:${op.rowId}`)) continue;
      const raw = await children.get(op.rowId);
      // The row itself is not here: the push has its own answer for that (`row-missing`),
      // and there is no link to resolve on a row this store does not hold.
      const parentId = parentIdOf(raw, link.field);
      // A blank link is the not-null defect of T2/T3, not this one: those already have
      // their own sentences and their own repair.
      if (parentId === null) continue;
      if (state.live.has(parentId)) continue;

      const gone = await dequeueRows(tx, queued, new Set([`${op.table}:${op.rowId}`]), removed);
      if (gone.size === 0) continue;
      unrecoverable.push({
        table: link.table,
        rowId: op.rowId,
        message: unsendableMessage(
          op.rowId,
          parentId,
          state.deleted.has(parentId) ? 'deleted' : 'absent',
        ),
      });
    }
  }
}

/**
 * Why this child went out of the queue: its parent is not something the account will have.
 * One sentence, naming both rows, in this device's words — the row was never sent, so
 * nothing about it is a cloud rejection (S17).
 */
function unsendableMessage(rowId: string, parentId: string, state: 'absent' | 'deleted'): string {
  const which = state === 'deleted' ? 'is deleted on this device' : 'is not stored on this device';
  return `${rowId} belongs to ${parentId}, which ${which}: not queued`;
}

/* ------------------------------------ a parent out of retries, and the child that needs it */

/**
 * S18-S20: gives an out-of-budget parent a fresh offer when a queued child still needs it.
 *
 * The situation is L11: `pushable()` offers only `op.attempts < maxAttempts`
 * (`src/cloud/outbox.ts:153`), so a parent that spent its five attempts in the earlier
 * rounds is *queued and never sent*. Its row is here and whole — T3 repaired what had to
 * be repaired, and T5 therefore does not withhold the child — so the child goes out alone
 * and `sets_exercise_session_fkey` refuses it (L10).
 *
 * The cure is the store's own write path, never a queue method: `writeStamped` reads the
 * row it is about to replace, counts its `rev` and appends its op in the same transaction,
 * so the parent gets a higher `rev` (the wire orders by it), one op with `attempts: 0`, and
 * the queue's dependency order sends it before the child. That is S18.
 *
 * Three bounds keep it from becoming a retry loop:
 *
 * - only a parent whose last error names a constraint this device repairs — `not-null` or
 *   `foreign key` — is offered again. A parent refused for any other reason keeps its dead
 *   op: rewriting the row would not change the answer (S19);
 * - only a child that is itself still offered asks, so a queue with nothing to send writes
 *   nothing;
 * - one restamp per parent per pass, tracked in `restamped`, however many children point at
 *   it — one `rev`, one op, no duplicate (S20).
 */
async function restampExhaustedParents(
  tx: WriteTx,
  input: {
    readonly queued: readonly QueuedOp[];
    readonly removed: ReadonlySet<string>;
    readonly parents: ReadonlyMap<StoreName, ParentState>;
    readonly sync: RowSyncDeps;
  },
): Promise<void> {
  const { queued, removed, parents, sync } = input;

  // The parents that have nothing left to spend, and whose last word was a constraint this
  // device fixes by rewriting the row (S19). Anything else is not a candidate at all.
  const spent = new Set<string>();
  for (const op of queued) {
    if (op.attempts < DEFAULT_MAX_ATTEMPTS) continue;
    if (!namesRepairedConstraint(op.lastError)) continue;
    spent.add(`${op.table}:${op.rowId}`);
  }
  if (spent.size === 0) return;

  const restamped = new Set<string>();

  for (const link of CHILD_LINKS) {
    const children = queued.filter(
      (op) =>
        op.table === link.table &&
        op.attempts < DEFAULT_MAX_ATTEMPTS &&
        !removed.has(`${op.table}:${op.rowId}`),
    );
    if (children.length === 0) continue;
    const state = parents.get(link.parentStore);
    if (state === undefined) continue;
    const store = keyedStore(tx.objectStore(tableTarget(link.table).store));

    for (const op of children) {
      const parentId = parentIdOf(await store.get(op.rowId), link.field);
      if (parentId === null) continue;
      // A parent that is not here, or is only a tombstone, is the withhold's business:
      // nothing local can send it, so there is nothing to restamp either.
      if (!state.live.has(parentId)) continue;
      const wanted = `${link.parentTable}:${parentId}`;
      if (!spent.has(wanted) || restamped.has(wanted)) continue;
      const row = state.stored.get(parentId);
      if (row === undefined) continue;
      await writeStamped({ ...sync, tx, table: link.parentTable, key: parentId, row });
      restamped.add(wanted);
    }
  }
}

/**
 * Whether the cloud's last word on an op is one of the two constraints this device had to
 * fix by rewriting a row: the `not-null` of L3 and the foreign keys T3-T5 restore (S19).
 * Anything else — a permission, an outage, a schema drift — is not something a restamp can
 * cure, and retrying it forever is exactly what the retry budget exists to prevent.
 */
function namesRepairedConstraint(lastError: string | null): boolean {
  if (lastError === null) return false;
  const message = lastError.toLowerCase();
  return message.includes('not-null') || message.includes('foreign key');
}

/** The queued op a `meta` row holds, or `null` for any other row of that store. */
function queuedOpOf(raw: unknown): QueuedOp | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as { readonly key?: unknown; readonly value?: unknown };
  if (typeof candidate.key !== 'string' || !candidate.key.startsWith(OUTBOX_OP_PREFIX)) return null;
  const op = candidate.value;
  if (typeof op !== 'object' || op === null) return null;
  const pending = op as {
    readonly table?: unknown;
    readonly rowId?: unknown;
    readonly attempts?: unknown;
    readonly lastError?: unknown;
  };
  if (typeof pending.table !== 'string' || typeof pending.rowId !== 'string') return null;
  return {
    key: candidate.key,
    table: pending.table as SyncTable,
    rowId: pending.rowId,
    // A row written before the counter existed has spent nothing, and a cloud message is
    // only ever a string: both are read defensively instead of trusted.
    attempts: typeof pending.attempts === 'number' ? pending.attempts : 0,
    lastError: typeof pending.lastError === 'string' ? pending.lastError : null,
  };
}
