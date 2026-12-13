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
        if (await dequeue(tx, TABLE, row.id)) {
          unrecoverable.push({
            table: TABLE,
            rowId: row.id,
            message: unrecoverableMessage(row.id, sessionId),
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
 * Removes every queued op of one row, inside the repair's own transaction, and answers
 * whether there was one. Only the ops of *this* row: the table keeps syncing, and one row
 * this device cannot express is not a reason to hold back the rest of it (S8).
 */
async function dequeue(tx: WriteTx, table: SyncTable, rowId: string): Promise<boolean> {
  const meta = keyedStore(tx.objectStore('meta'));
  let removed = false;
  for (const raw of await meta.getAll()) {
    const key = queuedOpKeyOf(raw, table, rowId);
    if (key === null) continue;
    await meta.delete(key);
    removed = true;
  }
  return removed;
}

/** The `meta` key of a queued op for this row, or `null` for any other row. */
function queuedOpKeyOf(raw: unknown, table: SyncTable, rowId: string): string | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as { readonly key?: unknown; readonly value?: unknown };
  if (typeof candidate.key !== 'string' || !candidate.key.startsWith(OUTBOX_OP_PREFIX)) return null;
  const op = candidate.value;
  if (typeof op !== 'object' || op === null) return null;
  const pending = op as { readonly table?: unknown; readonly rowId?: unknown };
  return pending.table === table && pending.rowId === rowId ? candidate.key : null;
}
