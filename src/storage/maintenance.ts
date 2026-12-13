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
 */

import { OUTBOX_OP_PREFIX } from './constants';
import type { Database } from './db';
import { isTombstone } from './mappers';
import type { ChildRowDefect, ChildRowRepairReport, OrphanReport } from './port';
import type { ExerciseSessionRow, SetRecordRow, StoreName } from './records';
import type { SyncTable } from '../cloud/types';
import { keyedStore, writeStamped, type RowSyncDeps, type WriteTx } from './sync';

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
 * S7-S9: repairs the legacy `exerciseSessions` rows, in one transaction, and answers with
 * what it did. `sync` supplies the queue sink and the instant, so the write is stamped and
 * queued exactly like any other (see the file header for the rules).
 */
export async function repairChildRows(
  database: Database,
  sync: RowSyncDeps,
): Promise<ChildRowRepairReport> {
  return database.write(REPAIR_STORES, async (tx) => {
    const exerciseSessions = await tx.objectStore('exerciseSessions').getAll();
    const legacy = exerciseSessions.filter(needsRepair);
    // S10: nothing to repair is not a pass to spend. The transaction commits nothing.
    if (legacy.length === 0) return { repaired: [], unrecoverable: [] };

    const sets = await tx.objectStore('sets').getAll();
    const sessions = await tx.objectStore('sessions').getAll();
    const repaired: string[] = [];
    const unrecoverable: ChildRowDefect[] = [];

    for (const row of legacy) {
      // The parent is the data (L6): a set carries `sessionId`, and the parent session
      // carries the `scheduledDate` the child mirrors.
      const sessionId = isBlank(row.sessionId) ? sessionIdOf(row.id, sets) : row.sessionId;
      const parent =
        sessionId === null ? undefined : sessions.find((entry) => entry.id === sessionId);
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
        // `sets_exercise_session_fkey` (L7) — a rejection about nothing the owner can fix.
        const children = sets.filter((set) => set.exerciseSessionId === row.id);
        const removed = await dequeueRows(tx, [
          { table: TABLE, rowId: row.id },
          ...children.map((set) => ({ table: CHILD, rowId: set.id })),
        ]);
        if (removed.has(`${TABLE}:${row.id}`)) {
          unrecoverable.push({
            table: TABLE,
            rowId: row.id,
            message: unrecoverableMessage(row.id, sessionId),
          });
        }
        for (const set of children) {
          if (!removed.has(`${CHILD}:${set.id}`)) continue;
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
 * One scan of the queue for the whole group, so a parent and every set that hangs from it
 * cost no more reading than the single row did before the cascade existed (S11).
 */
async function dequeueRows(
  tx: WriteTx,
  rows: readonly { readonly table: SyncTable; readonly rowId: string }[],
): Promise<ReadonlySet<string>> {
  const removed = new Set<string>();
  if (rows.length === 0) return removed;
  const wanted = new Set(rows.map((row) => `${row.table}:${row.rowId}`));
  const meta = keyedStore(tx.objectStore('meta'));
  for (const raw of await meta.getAll()) {
    const op = queuedOpOf(raw);
    if (op === null) continue;
    const id = `${op.table}:${op.rowId}`;
    if (!wanted.has(id)) continue;
    await meta.delete(op.key);
    removed.add(id);
  }
  return removed;
}

/** The queued op a `meta` row holds, or `null` for any other row of that store. */
function queuedOpOf(
  raw: unknown,
): { readonly key: string; readonly table: SyncTable; readonly rowId: string } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as { readonly key?: unknown; readonly value?: unknown };
  if (typeof candidate.key !== 'string' || !candidate.key.startsWith(OUTBOX_OP_PREFIX)) return null;
  const op = candidate.value;
  if (typeof op !== 'object' || op === null) return null;
  const pending = op as { readonly table?: unknown; readonly rowId?: unknown };
  if (typeof pending.table !== 'string' || typeof pending.rowId !== 'string') return null;
  return { key: candidate.key, table: pending.table as SyncTable, rowId: pending.rowId };
}
