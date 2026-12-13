/**
 * The sync-facing storage surface — odd/tasks/cloud-sync.md T3/T4/T6, specs S1, S4, S5,
 * S6, S7.
 *
 * What these tests prove, and what they deliberately do not:
 *
 * - a local write bumps `rev` and stamps `updatedAt`, so a pushed row can be ordered and
 *   a conflict can be decided;
 * - a row written before the sync columns existed still reads, with defaults;
 * - `applySyncRow` writes a pulled row as received, including the two writes the
 *   app-facing API refuses to make, and nothing it accepts is refused;
 * - a tombstone is hidden from every app-facing read and stays on disk;
 * - the push watermark is in `meta` and survives a reopen;
 * - the queue op commits **with** the row: a sink that fails takes the row down with it.
 *
 * It does not prove the network, the merge rule or RLS — those are `src/cloud/sync.test.ts`
 * and a live Supabase project (see `docs/cloud-sync.md` §6).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createStorage,
  DB_NAME,
  deleteSessionConfirmation,
  isStorageError,
  META_KEYS,
  OUTBOX_OP_PREFIX,
  pendingOp,
  type IndexedDbStorage,
  type PendingSyncOp,
  type StoredSyncRow,
  type SyncQueueSink,
} from '../../src/storage';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../supabase/types';
import { applyToStorage, localStoreOf, syncedValues } from '../../src/cloud/apply';
import { DEFAULT_MAX_ATTEMPTS, type SyncTable } from '../../src/cloud/types';
import { memorySyncStore } from '../../src/cloud/outbox';
import { SupabaseSyncRemote } from '../../src/cloud/remote';
import { createSyncService } from '../../src/cloud/sync';
import type { ChildRowRepairPort } from '../../src/cloud/sync';
import { days, exercise, exerciseSession, freshIndexedDb, openRaw, setRecord, T0, workoutSession, type RawDatabase } from './harness';

/** What the synced column of a stored row looks like, as a test asserts it. */
interface StoredSync {
  readonly rev: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
}

interface StoredRow {
  readonly id?: string;
  readonly key?: string;
  readonly sync?: StoredSync;
}

let clock = T0;
let storage: IndexedDbStorage;
let raw: RawDatabase;

beforeEach(async () => {
  freshIndexedDb();
  clock = T0;
  storage = createStorage({ now: () => clock });
  await storage.open();
  raw = await openRaw(DB_NAME);
});

afterEach(() => {
  raw.close();
  storage.close();
});

async function storedRow(store: string, key: string): Promise<StoredRow | undefined> {
  const rows = await raw.all<StoredRow>(store);
  return rows.find((row) => row.id === key || row.key === key);
}

function syncOfRow(row: StoredRow | undefined): StoredSync | undefined {
  return row?.sync;
}

describe('T3 every repository write is stamped', () => {
  it('writes rev 1 on the first save and rev 2 on the second, stamping updatedAt', async () => {
    const library = exercise({ name: 'Sentadilla trasera' });
    await storage.exercises.save(library);

    const first = syncOfRow(await storedRow('exercises', library.id));
    expect(first).toEqual({ rev: 1, updatedAt: T0, deletedAt: null });

    clock = days(1);
    await storage.exercises.save({ ...library, name: 'Sentadilla libre' });

    const second = syncOfRow(await storedRow('exercises', library.id));
    expect(second).toEqual({ rev: 2, updatedAt: days(1), deletedAt: null });

    // The domain read is unchanged by all of this: the app never sees the metadata.
    expect(await storage.exercises.byId(library.id)).toEqual({
      ...library,
      name: 'Sentadilla libre',
    });
  });

  it('stamps a session and each of its exercise sessions in one write', async () => {
    const session = workoutSession({ exercises: [exerciseSession(), exerciseSession()] });
    await storage.sessions.create(session);

    expect(syncOfRow(await storedRow('sessions', session.id))?.rev).toBe(1);
    for (const exerciseRow of session.exercises) {
      expect(syncOfRow(await storedRow('exerciseSessions', exerciseRow.id))?.rev).toBe(1);
    }
  });

  it('stamps the single-row meta records too, and leaves the device-local answer alone', async () => {
    await storage.meta.savePhaseState({ block: 1, passedBlocks: 0 });
    expect(syncOfRow(await storedRow('meta', META_KEYS.phaseState))?.rev).toBe(1);

    await storage.meta.saveStorageAnswer({ persisted: false, checkedAt: T0 });
    // Q-4: a storage answer is this browser's, not the account's. Queuing it would ask a
    // push to send a column that does not exist.
    expect(syncOfRow(await storedRow('meta', META_KEYS.storage))).toBeUndefined();
  });
});

describe('T3 a row written before the sync columns existed', () => {
  it('still reads, and reads with defaults from the sync surface', async () => {
    await raw.put('exercises', {
      id: 'legacy-exercise',
      name: 'Prensa',
      primaryMuscle: 'quadriceps',
      pattern: 'squat',
      equipment: 'machine',
      loadIncrementKg: 5,
      isCustom: false,
      isArchived: 0,
    });

    const library = exercise({ id: 'legacy-exercise', name: 'Prensa' });
    expect((await storage.exercises.byId('legacy-exercise'))?.name).toBe('Prensa');

    const sync = await storage.sync.readSyncRow('exercises', 'legacy-exercise');
    expect(sync?.sync).toEqual({ rev: 0, updatedAt: 0, deletedAt: null });
    expect(sync?.record['name']).toBe('Prensa');
    expect(sync?.record).not.toHaveProperty('sync');

    // The first write of an old row is rev 1, not rev 0: `rev` counts writes.
    await storage.exercises.save(library);
    expect(syncOfRow(await storedRow('exercises', 'legacy-exercise'))?.rev).toBe(1);
  });

  it('is invisible to a sweep that starts after instant zero, until it is written', async () => {
    await raw.put('bodyMeasurements', {
      id: 'legacy-measure',
      date: T0,
      weightKg: 82.5,
      waistCm: null,
      chestCm: null,
      armCm: null,
      thighCm: null,
      hipCm: null,
      bodyFatPercent: null,
      provenance: 'manual',
    });

    expect(await storage.sync.listSyncRows('body_measurements', 0)).toEqual([]);
    expect(await storage.sync.listSyncRows('body_measurements', -1)).toHaveLength(1);
  });
});

describe('T4 the sync surface writes what the app-facing API refuses', () => {
  it('inserts a set whose index does not extend the list, for an existing session', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const exerciseRow = session.exercises[0]!;

    // The app-facing path refuses this: a confirmed set must extend the list (§5.4).
    await expect(
      storage.sessions.confirmSet(session.id, exerciseRow.id, setRecord({ index: 2 })),
    ).rejects.toSatisfy((error: unknown) => isStorageError(error) && error.code === 'invalidIndex');
    expect(await raw.count('sets')).toBe(0);

    // The sync path accepts it as received: the row was already decided remotely.
    const pulled: StoredSyncRow = {
      table: 'sets',
      id: 'pulled-set-3',
      sync: { rev: 4, updatedAt: days(2), deletedAt: null },
      record: {
        id: 'pulled-set-3',
        exerciseSessionId: exerciseRow.id,
        sessionId: session.id,
        index: 3,
        weightKg: 102.5,
        targetReps: 6,
        actualReps: 5,
        effort: 2,
        discomfort: null,
        confirmedAt: days(2),
      },
    };
    await storage.sync.applySyncRow('sets', pulled);

    const reloaded = await storage.sessions.byId(session.id);
    expect(reloaded?.exercises[0]?.sets.map((set) => set.index)).toEqual([3]);
    expect(reloaded?.exercises[0]?.sets[0]?.weightKg).toBe(102.5);

    // And the guard is still there for the next app-facing write: no gap is allowed.
    await expect(
      storage.sessions.confirmSet(session.id, exerciseRow.id, setRecord({ index: 5 })),
    ).rejects.toSatisfy((error: unknown) => isStorageError(error) && error.code === 'invalidIndex');
  });

  it('inserts an exercise session and a finished session that no app write would create', async () => {
    await storage.sync.applySyncRow('sessions', {
      table: 'sessions',
      id: 'pulled-session',
      sync: { rev: 3, updatedAt: days(3), deletedAt: null },
      record: {
        id: 'pulled-session',
        planDayId: 'pulled-plan-day',
        dayNameSnapshot: 'PIERNA',
        scheduledDate: days(3),
        startedAt: days(3),
        endedAt: days(3) + 3_600_000,
        phase: { kind: 'normal' },
        status: 'completed',
        deletionPending: false,
      },
    });
    await storage.sync.applySyncRow('session_exercises', {
      table: 'session_exercises',
      id: 'pulled-exercise-session',
      sync: { rev: 2, updatedAt: days(3), deletedAt: null },
      record: {
        id: 'pulled-exercise-session',
        sessionId: 'pulled-session',
        sessionDate: days(3),
        order: 1,
        exerciseId: 'pulled-exercise',
        exerciseNameSnapshot: 'Prensa',
        prescription: {
          sets: 3,
          repRange: { lowerBound: 6, upperBound: 10 },
          targetRIR: { lowerBound: 1, upperBound: 3 },
          restSeconds: 120,
        },
        recommendation: null,
        decision: null,
        recommendedWeightKg: null,
        usedWeightKg: 120,
        loadDeltaKg: null,
        status: 'done',
        completedAt: days(3) + 3_600_000,
      },
    });

    const history = await storage.sessions.recent(10);
    expect(history.map((entry) => entry.id)).toEqual(['pulled-session']);
    expect(history[0]?.status).toBe('completed');
    expect(history[0]?.exercises[0]?.usedWeightKg).toBe(120);

    // A pulled row is not a local change: pushing it back would echo.
    expect(await storage.sync.queue().allOps()).toEqual([]);
  });

  it('applies the two single-row tables under their fixed meta keys', async () => {
    await storage.sync.applySyncRow('profiles', {
      table: 'profiles',
      id: META_KEYS.profile,
      sync: { rev: 2, updatedAt: days(1), deletedAt: null },
      record: {
        key: META_KEYS.profile,
        value: {
          id: 'pulled-profile',
          displayName: 'Robert',
          massUnit: 'kilograms',
          weightGoal: 'maintain',
          weeklyTrainingDays: 3,
          availableEquipment: ['barbell'],
          autoStartRestTimer: true,
        },
      },
    });

    expect((await storage.profile.read())?.weeklyTrainingDays).toBe(3);
    expect(syncOfRow(await storedRow('meta', META_KEYS.profile))?.rev).toBe(2);

    // The sweep over a single-row table answers that one row, not the queue ops and the
    // watermark that share the `meta` store with it.
    expect((await storage.sync.listSyncRows('profiles', -1)).map((row) => row.id)).toEqual([
      META_KEYS.profile,
    ]);
  });
});

describe('T4/T6 a tombstone hides the row and keeps the bytes', () => {
  it('hides a soft-deleted exercise from every app-facing read', async () => {
    const library = exercise({ name: 'Prensa' });
    await storage.exercises.save(library);

    await storage.sync.applySyncRow('exercises', {
      table: 'exercises',
      id: library.id,
      sync: { rev: 2, updatedAt: days(1), deletedAt: days(1) },
      record: { ...(await storage.sync.readSyncRow('exercises', library.id))!.record },
    });

    expect(await storage.exercises.all()).toEqual([]);
    expect(await storage.exercises.byId(library.id)).toBeUndefined();
    expect(await storage.exercises.byPattern('squat')).toEqual([]);

    // The bytes are still there, with the metadata a merge needs.
    expect(await raw.count('exercises')).toBe(1);
    const kept = await storage.sync.readSyncRow('exercises', library.id);
    expect(kept?.sync.deletedAt).toBe(days(1));
    expect(kept?.record['name']).toBe('Prensa');
  });

  it('hides a soft-deleted session from the history and from resume', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    await storage.sessions.confirmSet(session.id, session.exercises[0]!.id, setRecord());

    const live = await storage.sync.readSyncRow('sessions', session.id);
    await storage.sync.applySyncRow('sessions', {
      table: 'sessions',
      id: session.id,
      sync: { rev: 9, updatedAt: days(4), deletedAt: days(4) },
      record: live!.record,
    });

    expect(await storage.sessions.recent(10)).toEqual([]);
    expect(await storage.sessions.inProgress()).toBeUndefined();
    expect(await storage.sessions.byId(session.id)).toBeUndefined();
    expect(await raw.count('sessions')).toBe(1);
    expect(await raw.count('sets')).toBe(1);
  });
});

describe('T3 the push watermark', () => {
  it('is stored in meta, only moves forward, and survives a reopen', async () => {
    expect(await storage.sync.readPushWatermark('sets')).toBeNull();

    await storage.sync.writePushWatermark('sets', days(2));
    expect(await storage.sync.readPushWatermark('sets')).toBe(days(2));

    // A re-push must not rewind a table.
    await storage.sync.writePushWatermark('sets', days(1));
    expect(await storage.sync.readPushWatermark('sets')).toBe(days(2));

    const metaRow = await storedRow('meta', META_KEYS.syncWatermarks);
    expect(metaRow).toBeDefined();

    storage.close();
    raw.close();
    storage = createStorage({ now: () => clock });
    await storage.open();
    raw = await openRaw(DB_NAME);

    expect(await storage.sync.readPushWatermark('sets')).toBe(days(2));
    expect(await storage.sync.readPushWatermark('sessions')).toBeNull();
  });
});

describe('T3 the queue op commits with the row', () => {
  it('is present after a completed write, in the op shape the sync service consumes', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);

    const ops: readonly PendingSyncOp[] = await storage.sync.queue().allOps();
    const ids = ops.map((op) => op.id);
    expect(ids).toContain(`sessions:${session.id}:1`);
    expect(ids).toContain(`session_exercises:${session.exercises[0]!.id}:1`);
    expect(ops.every((op) => op.op === 'upsert' && op.attempts === 0 && op.lastError === null)).toBe(
      true,
    );

    const metaKeys = (await raw.all<StoredRow>('meta')).map((row) => row.key);
    expect(metaKeys).toContain(`${OUTBOX_OP_PREFIX}sessions:${session.id}:1`);
  });

  it('queues a deletion as a delete op, never as a silent removal', async () => {
    const library = exercise({ id: 'custom-exercise' });
    await storage.exercises.save(library);
    await storage.exercises.remove(library.id);

    const ops = await storage.sync.queue().allOps();
    const deletion = ops.find((op) => op.table === 'exercises' && op.op === 'delete');
    expect(deletion?.rowId).toBe(library.id);
    expect(deletion?.rev).toBe(2);
    expect(await raw.count('exercises')).toBe(0);
  });

  it('queues no deletion for a row a pull already turned into a tombstone', async () => {
    // A pulled deletion is written into the store as a tombstone, hidden from every read.
    // A day saved afterwards prunes it like any other absent row, and that used to push a
    // deletion for a row the server had already deleted (odd/tasks/backlog-closeout.md T3).
    const day = {
      id: 'seed-day-leg',
      name: 'PIERNA',
      order: 0,
      items: [
        {
          id: 'seed-item-leg-1',
          planDayId: 'seed-day-leg',
          order: 0,
          exerciseId: 'seed-ex-sentadilla-trasera',
          exerciseNameSnapshot: 'Sentadilla trasera',
          prescription: {
            sets: 3,
            repRange: { lowerBound: 8, upperBound: 8 },
            targetRIR: { lowerBound: 1, upperBound: 1 },
            restSeconds: 180,
          },
        },
      ],
    };
    await storage.plan.save(day);
    // What the sync layer writes when a pulled row arrives deleted: the row, with a stamp.
    await raw.put('planItems', {
      ...day.items[0],
      sync: { rev: 4, updatedAt: days(1), deletedAt: days(1) },
    });
    const before = (await storage.sync.queue().allOps()).length;

    await storage.plan.save({ ...day, items: [] });

    expect(await raw.count('planItems')).toBe(0);
    const after = await storage.sync.queue().allOps();
    expect(after.filter((op) => op.op === 'delete' && op.rowId === 'seed-item-leg-1')).toEqual([]);
    // The day itself was written, so the queue did move: this test is not passing by doing nothing.
    expect(after.length).toBeGreaterThan(0);
    expect(before).toBeGreaterThan(0);
  });

  it('leaves neither row nor op behind when the queue write fails', async () => {
    // A sink that fails stands in for a crash between the two writes: because the op is
    // written with the row's own transaction, the abort takes the row with it.
    const refusing: SyncQueueSink = {
      enqueue: () => Promise.reject(new Error('the queue is unavailable')),
    };
    storage.close();
    raw.close();
    storage = createStorage({ now: () => clock, queue: refusing });
    await storage.open();
    raw = await openRaw(DB_NAME);

    const session = workoutSession({ exercises: [exerciseSession()] });
    await expect(storage.sessions.create(session)).rejects.toThrow();

    expect(await raw.count('sessions')).toBe(0);
    expect(await raw.count('exerciseSessions')).toBe(0);
    expect(
      (await raw.all<StoredRow>('meta')).filter((row) => String(row.key).startsWith(OUTBOX_OP_PREFIX)),
    ).toEqual([]);
  });

  it('serves the queue contract the sync service drains: putOps, removeOps, one op per row', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);

    const queue = storage.sync.queue();
    const ops = await queue.allOps();
    // Every op is stamped with the instant its row was written, so age ordering is real.
    expect(ops.every((op) => op.queuedAt === T0)).toBe(true);

    // The retry counter is the queue's to advance; the store just persists it.
    const target = ops[0]!;
    await queue.putOps([{ ...target, attempts: 2, lastError: 'offline' }]);
    const retried = (await queue.allOps()).find((op) => op.id === target.id);
    expect(retried?.attempts).toBe(2);
    expect(retried?.lastError).toBe('offline');

    // An acknowledged op leaves the store; nothing else is touched.
    await queue.removeOps([target.id]);
    const remaining = await queue.allOps();
    expect(remaining.map((op) => op.id)).not.toContain(target.id);
    expect(remaining).toHaveLength(ops.length - 1);
  });
});

/* ------------------------------------------------------------------ T2 / S5-S6 */

const USER_ID = '11111111-1111-4111-8111-111111111111';

/**
 * The not-null columns of the tables a session aggregate touches, plus the flat one T7
 * uses — all read from the migrations, none of them defaulted (`exercises`:
 * `supabase/migrations/20261109120500_exercises.sql:10-19`).
 */
const NOT_NULL: Readonly<Record<string, readonly string[]>> = {
  sessions: ['scheduled_date'],
  session_exercises: ['session_id', 'session_date'],
  sets: ['exercise_session_id', 'session_id'],
  exercises: ['name', 'primary_muscle', 'pattern', 'equipment'],
};

/**
 * The foreign keys this fake enforces, and the constraint names Supabase generated. The
 * `sets` one is quoted verbatim from the owner's project (L7 of
 * `odd/tasks/sync-failure-diagnosis.md`): a `sets` row whose exercise session the cloud
 * never received is refused, whatever its own columns look like.
 */
const FOREIGN_KEYS: Readonly<
  Record<
    string,
    readonly { readonly column: string; readonly parent: string; readonly constraint: string }[]
  >
> = {
  // `supabase/migrations/20261109120700_session_exercises.sql:34`: an exercise session
  // cannot exist without the session it was recorded in. S15's rule is this key.
  session_exercises: [
    {
      column: 'session_id',
      parent: 'sessions',
      constraint: 'session_exercises_session_fkey',
    },
  ],
  sets: [
    { column: 'session_id', parent: 'sessions', constraint: 'sets_session_id_fkey' },
    {
      column: 'exercise_session_id',
      parent: 'session_exercises',
      constraint: 'sets_exercise_session_fkey',
    },
  ],
};

/**
 * Postgres, as far as this file needs it: it records the payload and answers the exact
 * constraints the owner's project answered — `null value in column "session_id" of
 * relation "session_exercises" violates not-null constraint` (L3) for a row that arrived
 * without a required column, and `insert or update on table "sets" violates foreign key
 * constraint "sets_exercise_session_fkey"` (L7) for a child whose parent never arrived.
 * A test can therefore prove a rejection was not provoked instead of trusting the guard
 * that was supposed to withhold the row.
 */
class FakePostgres {
  readonly upserts: { readonly table: string; readonly rows: readonly Record<string, unknown>[] }[] = [];
  /** Every constraint rejection, so a test can prove the push provoked none. */
  readonly rejections: string[] = [];
  /** The local ids the tables hold, so a child can be checked against its parent. */
  private readonly held = new Map<string, Set<string>>();

  readonly auth = {
    getSession: () =>
      Promise.resolve({ data: { session: { user: { id: USER_ID } } }, error: null }),
  };

  rows(table: string): readonly Record<string, unknown>[] {
    return this.upserts.filter((entry) => entry.table === table).flatMap((entry) => entry.rows);
  }

  /** Whether `table` holds this row; the wire id carries the owner, the table does not. */
  private holds(table: string, value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const local = value.startsWith(`${USER_ID}:`) ? value.slice(USER_ID.length + 1) : value;
    return this.held.get(table)?.has(local) === true;
  }

  private hold(table: string, id: unknown): void {
    if (typeof id !== 'string') return;
    const local = id.startsWith(`${USER_ID}:`) ? id.slice(USER_ID.length + 1) : id;
    const ids = this.held.get(table) ?? new Set<string>();
    ids.add(local);
    this.held.set(table, ids);
  }

  from(table: string): unknown {
    return {
      upsert: (rows: readonly Record<string, unknown>[]) => {
        this.upserts.push({ table, rows: rows.map((row) => ({ ...row })) });
        for (const column of NOT_NULL[table] ?? []) {
          const offender = rows.find((row) => row[column] === undefined || row[column] === null);
          if (offender !== undefined) {
            const message = `null value in column "${column}" of relation "${table}" violates not-null constraint`;
            this.rejections.push(message);
            return Promise.resolve({ error: { message } });
          }
        }
        for (const key of FOREIGN_KEYS[table] ?? []) {
          const offender = rows.find((row) => !this.holds(key.parent, row[key.column]));
          if (offender !== undefined) {
            // Verbatim: this is the sentence the owner's card showed.
            const message = `insert or update on table "${table}" violates foreign key constraint "${key.constraint}"`;
            this.rejections.push(message);
            return Promise.resolve({ error: { message } });
          }
        }
        for (const row of rows) this.hold(table, row['id']);
        return Promise.resolve({ error: null });
      },
      // The pass pulls after it pushes; this fake answers "nothing newer" so the push is
      // what the assertions see.
      select: () => {
        const page = {
          gte: () => page,
          or: () => page,
          order: () => page,
          limit: () => Promise.resolve({ data: [], error: null }),
        };
        return page;
      },
    };
  }
}

/**
 * One real pass over the real store, with the real encoder and a fake Postgres.
 *
 * `repair` is off by default: that is the pass of T2, where the store offers no repair and
 * the withholding guard is the only net. `repair: true` wires the store's own repair into
 * the pass, which is what T3 adds.
 */
async function pushTo(database: FakePostgres, options: { readonly repair?: boolean } = {}) {
  const queue = storage.sync.queue();
  const repair = options.repair === true ? boundRepair() : undefined;
  const service = createSyncService({
    remote: new SupabaseSyncRemote(database as unknown as SupabaseClient<Database>),
    store: {
      ...memorySyncStore(),
      allOps: () => queue.allOps(),
      putOps: (ops) => queue.putOps(ops),
      removeOps: (ids) => queue.removeOps(ids),
    },
    local: localStoreOf(storage.sync),
    apply: applyToStorage(storage.sync),
    ...(repair === undefined ? {} : { repair }),
    now: () => clock,
  });
  return service.pass();
}

/** The repair the store offers, bound: the pass calls it, the store owns its transaction. */
function boundRepair(): ChildRowRepairPort {
  const repair = storage.sync.repairChildRows?.bind(storage.sync);
  if (repair === undefined) throw new Error('the store offers no child-row repair');
  return { repairChildRows: repair };
}

/**
 * A child row as an older build stored it: an exercise session with neither `sessionId`
 * nor `sessionDate` (L5). Written raw, because no path of this build writes it.
 */
async function storeLegacyExerciseSession(rowId: string): Promise<void> {
  await raw.put('exerciseSessions', {
    id: rowId,
    order: 1,
    exerciseId: null,
    exerciseNameSnapshot: 'Prensa',
    prescription: {
      sets: 3,
      repRange: { lowerBound: 6, upperBound: 10 },
      targetRIR: { lowerBound: 1, upperBound: 3 },
      restSeconds: 120,
    },
    recommendation: null,
    decision: null,
    recommendedWeightKg: null,
    usedWeightKg: 40,
    loadDeltaKg: null,
    status: 'done',
    completedAt: T0,
  });
}

/**
 * The two calls `migrateHistory` makes for a row it finds unstamped
 * (`src/cloud/migrate.ts:257-296`): the op first, then the row stamped as stored. That is
 * how a legacy row reaches a push in production, so it is how it reaches one here.
 */
async function stampAsMigrated(table: SyncTable, rowId: string): Promise<void> {
  await storage.sync.queue().putOps([pendingOp({ table, rowId, op: 'upsert', rev: 1, at: T0 })]);
  const stored = await storage.sync.readSyncRow(table, rowId);
  if (stored === undefined) throw new Error(`${table}:${rowId} is not stored`);
  await storage.sync.applySyncRow(table, {
    table,
    id: rowId,
    sync: { rev: 1, updatedAt: T0, deletedAt: null },
    record: { ...stored.record },
  });
}

describe('T2/S5 the session aggregate reaches the cloud with its parent', () => {
  it('sends the parent local id on every child row, and the exercise session date', async () => {
    const session = workoutSession({ exercises: [exerciseSession(), exerciseSession()] });
    await storage.sessions.create(session);
    const first = session.exercises[0]!;
    await storage.sessions.confirmSet(session.id, first.id, setRecord());

    const database = new FakePostgres();
    const result = await pushTo(database);

    expect(database.rejections).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.pushed).toBe(4);

    // S5: `session_id` is the parent's local id on every child row. The wire carries it
    // with the owner prefix the parent's own `id` carries; the local id is the suffix.
    const exerciseRows = database.rows('session_exercises');
    expect(exerciseRows.map((row) => row['session_id'])).toEqual([
      `${USER_ID}:${session.id}`,
      `${USER_ID}:${session.id}`,
    ]);
    expect(exerciseRows.map((row) => row['session_date'])).toEqual([T0, T0]);

    const setRows = database.rows('sets');
    expect(setRows).toHaveLength(1);
    expect(setRows[0]?.['exercise_session_id']).toBe(`${USER_ID}:${first.id}`);
    // And the set's `session_id` equals the parent of its own exercise session.
    expect(setRows[0]?.['session_id']).toBe(exerciseRows[0]?.['session_id']);
  });

  it('holds back a stored child row with no parent link instead of sending a null', async () => {
    const session = workoutSession({ exercises: [] });
    await storage.sessions.create(session);

    // An older shape: written before the link and the date were denormalised onto the
    // child. Nothing local can repair it — the row holds no pointer at all to its
    // parent — and `migrateHistory` stamps and queues whatever the store holds, which is
    // how such a row reaches a push.
    await raw.put('exerciseSessions', {
      id: 'legacy-exercise-session',
      order: 1,
      exerciseId: null,
      exerciseNameSnapshot: 'Prensa',
      prescription: {
        sets: 3,
        repRange: { lowerBound: 6, upperBound: 10 },
        targetRIR: { lowerBound: 1, upperBound: 3 },
        restSeconds: 120,
      },
      recommendation: null,
      decision: null,
      recommendedWeightKg: null,
      usedWeightKg: 40,
      loadDeltaKg: null,
      status: 'done',
      completedAt: T0,
    });
    // The owner's set, whose own links are intact: it points at the defective parent.
    await raw.put('sets', {
      id: 'legacy-set',
      exerciseSessionId: 'legacy-exercise-session',
      sessionId: session.id,
      index: 1,
      weightKg: 40,
      targetReps: 8,
      actualReps: 8,
      effort: null,
      discomfort: null,
      confirmedAt: T0,
    });

    // `migrateHistory` is what puts such a row on the queue in production
    // (`src/cloud/migrate.ts:257-296`: `listSyncRows(table, -1)` → `isUnstamped` → `putOps`
    // → `applySyncRow` with `record: row.record`, the row exactly as it was stored). Its
    // two calls are made here instead of importing the module, because `src/cloud/migrate.ts`
    // reads `Storage` and this test project has no DOM lib.
    const op = pendingOp({
      table: 'session_exercises',
      rowId: 'legacy-exercise-session',
      op: 'upsert',
      rev: 1,
      at: T0,
    });
    const setOp = pendingOp({ table: 'sets', rowId: 'legacy-set', op: 'upsert', rev: 1, at: T0 });
    await storage.sync.queue().putOps([op, setOp]);
    await storage.sync.applySyncRow('session_exercises', {
      table: 'session_exercises',
      id: 'legacy-exercise-session',
      sync: { rev: 1, updatedAt: T0, deletedAt: null },
      record: { ...(await storage.sync.readSyncRow('session_exercises', 'legacy-exercise-session'))!.record },
    });
    await storage.sync.applySyncRow('sets', {
      table: 'sets',
      id: 'legacy-set',
      sync: { rev: 1, updatedAt: T0, deletedAt: null },
      record: { ...(await storage.sync.readSyncRow('sets', 'legacy-set'))!.record },
    });

    const queuedIds = (await storage.sync.queue().allOps()).map((queued) => queued.rowId);
    expect(queuedIds).toEqual(
      expect.arrayContaining(['legacy-exercise-session', 'legacy-set']),
    );

    const database = new FakePostgres();
    const result = await pushTo(database);

    // S6: the row the schema would reject is not sent, and neither is the set that hangs
    // from it — no rejection is provoked, on any table.
    expect(database.rejections).toEqual([]);
    expect(database.rows('session_exercises')).toEqual([]);
    expect(database.rows('sets')).toEqual([]);

    // ...but nothing is dropped in silence either: the pass says which row and which
    // link, and both rows stay on the device and in the queue.
    const failure = result.failures.find((entry) => entry.table === 'session_exercises');
    expect(failure?.stage).toBe('push');
    expect(failure?.message).toBe(
      'legacy-exercise-session has no sessionId, so the cloud would reject it: not sent',
    );
    expect(await raw.count('exerciseSessions')).toBe(1);
    expect(await raw.count('sets')).toBe(1);
    const keptOps = await storage.sync.queue().allOps();
    expect(keptOps.map((op) => op.rowId)).toEqual(
      expect.arrayContaining(['legacy-exercise-session', 'legacy-set']),
    );
    expect(keptOps.every((op) => op.attempts === 1 && op.lastError !== null)).toBe(true);
  });
});

/* ------------------------------------------------------------------ T3 / S7-S10 */

/**
 * The cure, over the real store: a legacy `exerciseSessions` row is repaired from what the
 * store still knows before the push offers it, and one that cannot be repaired is withheld
 * from the queue with a sentence of this device's own.
 */
describe('T3/S7 the legacy child row gets its parent back before the push', () => {
  it('takes sessionId from its set and session_date from the parent session, then sends both', async () => {
    const session = workoutSession({ exercises: [] });
    await storage.sessions.create(session);
    await storeLegacyExerciseSession('legacy-exercise-session');
    // The owner's set: its links are intact, and they are the pointer the child lost.
    await raw.put('sets', {
      id: 'legacy-set',
      exerciseSessionId: 'legacy-exercise-session',
      sessionId: session.id,
      index: 1,
      weightKg: 40,
      targetReps: 8,
      actualReps: 8,
      effort: null,
      discomfort: null,
      confirmedAt: T0,
    });
    await stampAsMigrated('session_exercises', 'legacy-exercise-session');
    await stampAsMigrated('sets', 'legacy-set');

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // S7: the recovered row went through the stamped write — a higher rev, and the op
    // that write queued is the migration's own, replaced (the count is pinned by the
    // idempotence test below, where no push drains the queue).
    const stored = await storage.sync.readSyncRow('session_exercises', 'legacy-exercise-session');
    expect(stored?.sync.rev).toBe(2);

    // What the push offers carries the recovered links, in both halves of the contract.
    expect(syncedValues('session_exercises', stored!.record)).toMatchObject({
      sessionId: session.id,
      sessionDate: T0,
    });
    expect(database.rejections).toEqual([]);
    expect(result.failures).toEqual([]);

    const rows = database.rows('session_exercises');
    expect(rows.map((row) => row['session_id'])).toEqual([`${USER_ID}:${session.id}`]);
    expect(rows.map((row) => row['session_date'])).toEqual([T0]);
    expect(database.rows('sets').map((row) => row['exercise_session_id'])).toEqual([
      `${USER_ID}:legacy-exercise-session`,
    ]);
    // Acknowledged, so nothing of it is left waiting.
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).not.toContain(
      'legacy-exercise-session',
    );
  });

  it('repairs once: the second pass finds the row whole, with the same rev and one op', async () => {
    const session = workoutSession({ exercises: [] });
    await storage.sessions.create(session);
    await storeLegacyExerciseSession('legacy-exercise-session');
    await raw.put('sets', {
      id: 'legacy-set',
      exerciseSessionId: 'legacy-exercise-session',
      sessionId: session.id,
      index: 1,
      weightKg: 40,
      targetReps: 8,
      actualReps: 8,
      effort: null,
      discomfort: null,
      confirmedAt: T0,
    });
    await stampAsMigrated('session_exercises', 'legacy-exercise-session');

    const repair = storage.sync.repairChildRows?.bind(storage.sync);
    expect(repair).toBeDefined();
    await repair!(T0);

    const first = await storage.sync.readSyncRow('session_exercises', 'legacy-exercise-session');
    const opsAfterFirst = (await storage.sync.queue().allOps())
      .filter((op) => op.table === 'session_exercises')
      .map((op) => op.id);
    expect(first?.sync.rev).toBe(2);
    expect(opsAfterFirst).toEqual(['session_exercises:legacy-exercise-session:2']);

    // S9: the second pass has nothing to do, so it writes nothing and queues nothing.
    clock = days(1);
    await repair!(days(1));

    const second = await storage.sync.readSyncRow('session_exercises', 'legacy-exercise-session');
    expect(second).toEqual(first);
    expect(
      (await storage.sync.queue().allOps())
        .filter((op) => op.table === 'session_exercises')
        .map((op) => op.id),
    ).toEqual(opsAfterFirst);
  });

  it('changes nothing about a healthy store: no write, no op, no revision', async () => {
    const session = workoutSession({ exercises: [exerciseSession(), exerciseSession()] });
    await storage.sessions.create(session);
    await storage.sessions.confirmSet(session.id, session.exercises[0]!.id, setRecord());

    const before = {
      sessions: await raw.all('sessions'),
      exerciseSessions: await raw.all('exerciseSessions'),
      sets: await raw.all('sets'),
      ops: await storage.sync.queue().allOps(),
    };

    await storage.sync.repairChildRows!(T0);

    expect(await raw.all('sessions')).toEqual(before.sessions);
    expect(await raw.all('exerciseSessions')).toEqual(before.exerciseSessions);
    expect(await raw.all('sets')).toEqual(before.sets);
    expect(await storage.sync.queue().allOps()).toEqual(before.ops);
  });
});

describe('T3/S8 a legacy row no set can vouch for is local news, not a cloud rejection', () => {
  it('keeps it, takes it out of the queue and names it in one sentence, and the rest syncs', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    // No set points at it and no parent can be found: nothing here can invent a link.
    await storeLegacyExerciseSession('legacy-exercise-session');
    await stampAsMigrated('session_exercises', 'legacy-exercise-session');
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).toContain(
      'legacy-exercise-session',
    );

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // Not dropped: the row is still on this device, byte for byte as the old build left it.
    const kept = await storage.sync.readSyncRow('session_exercises', 'legacy-exercise-session');
    expect(kept?.record['id']).toBe('legacy-exercise-session');
    expect(kept?.record).not.toHaveProperty('sessionId');
    expect(kept?.sync.rev).toBe(1);

    // Not offered for push: the queue no longer holds it, so it cannot burn an attempt.
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).not.toContain(
      'legacy-exercise-session',
    );

    // One sentence, naming it, in this device's vocabulary — `queue`, never `remote`.
    // (`reasonOfStages` in `src/cloud/useSync.ts` answers `remote` only for a `push` or
    // `pull` stage and `queue` for every other recorded one.)
    const failures = result.failures.filter((entry) => entry.table === 'session_exercises');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.stage).toBe('queue');
    expect(failures[0]?.message).toBe(
      'legacy-exercise-session has no sessionId and no stored set says which session it belongs to: not queued',
    );

    // S8: no cloud rejection was provoked, and the rest of the table did sync.
    expect(database.rejections).toEqual([]);
    const healthyId = session.exercises[0]!.id;
    expect(database.rows('session_exercises').map((row) => row['id'])).toEqual([
      `${USER_ID}:${healthyId}`,
    ]);
    expect(result.pushed).toBe(2);

    // ...and the next pass is quiet: the row is out of the offer, so nothing accuses it
    // again and the card can settle instead of staying red over a row nobody is sending.
    const second = await pushTo(new FakePostgres(), { repair: true });
    expect(second.failures).toEqual([]);
    expect(
      (await storage.sync.readSyncRow('session_exercises', 'legacy-exercise-session'))?.sync.rev,
    ).toBe(1);
  });
});

describe('T3/S7 the repair takes only what the store actually knows', () => {
  it('recovers the date alone from the parent session when the link is already there', async () => {
    const session = workoutSession({ exercises: [] });
    await storage.sessions.create(session);
    // `sessionId` present, `sessionDate` gone: half a legacy row, and half a repair.
    await storeLegacyExerciseSession('half-legacy');
    const stored = await storage.sync.readSyncRow('session_exercises', 'half-legacy');
    await raw.put('exerciseSessions', { ...stored!.record, sessionId: session.id });
    await stampAsMigrated('session_exercises', 'half-legacy');

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    const repaired = await storage.sync.readSyncRow('session_exercises', 'half-legacy');
    expect(repaired?.record['sessionDate']).toBe(T0);
    expect(repaired?.record['sessionId']).toBe(session.id);
    expect(repaired?.sync.rev).toBe(2);
    expect(database.rejections).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(database.rows('session_exercises').map((row) => row['session_date'])).toEqual([T0]);
  });

  it('leaves a soft-deleted row alone: a rewrite would clear a deletion with no way back', async () => {
    // A pull wrote this row deleted, and it is also missing its links. Repairing it would
    // push an upsert that clears `deleted_at` on the account.
    await raw.put('exerciseSessions', {
      id: 'deleted-legacy',
      order: 1,
      exerciseNameSnapshot: 'Prensa',
      prescription: {
        sets: 3,
        repRange: { lowerBound: 6, upperBound: 10 },
        targetRIR: { lowerBound: 1, upperBound: 3 },
        restSeconds: 120,
      },
      recommendation: null,
      decision: null,
      recommendedWeightKg: null,
      usedWeightKg: 40,
      loadDeltaKg: null,
      status: 'done',
      completedAt: T0,
      sync: { rev: 3, updatedAt: T0, deletedAt: T0 },
    });
    const before = await storage.sync.readSyncRow('session_exercises', 'deleted-legacy');

    await storage.sync.repairChildRows!(T0);

    expect(await storage.sync.readSyncRow('session_exercises', 'deleted-legacy')).toEqual(before);
    expect(await storage.sync.queue().allOps()).toEqual([]);
  });
});

describe('T3/S8 a row whose parent is not on this device either', () => {
  it('names the missing date in its own sentence and keeps the row as it was', async () => {
    // Its set still says which session it belongs to, and that session is not stored here:
    // the link is known, the date it mirrors is not.
    await storeLegacyExerciseSession('orphan-legacy');
    await raw.put('sets', {
      id: 'orphan-set',
      exerciseSessionId: 'orphan-legacy',
      sessionId: 'session-not-here',
      index: 1,
      weightKg: 40,
      targetReps: 8,
      actualReps: 8,
      effort: null,
      discomfort: null,
      confirmedAt: T0,
    });
    await stampAsMigrated('session_exercises', 'orphan-legacy');

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    const kept = await storage.sync.readSyncRow('session_exercises', 'orphan-legacy');
    expect(kept?.record).not.toHaveProperty('sessionId');
    expect(kept?.record).not.toHaveProperty('sessionDate');
    expect(kept?.sync.rev).toBe(1);

    const failures = result.failures.filter((entry) => entry.table === 'session_exercises');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.stage).toBe('queue');
    expect(failures[0]?.message).toBe(
      'orphan-legacy has no sessionDate and its session is not stored here: not queued',
    );
    expect(database.rows('session_exercises')).toEqual([]);
    expect(database.rejections).toEqual([]);
  });
});

/* ------------------------------------------------------------------ T4 / S11-S13 */

/**
 * The shape L7 reports, over the real store: the child is intact and the parent is stored,
 * but the parent cannot be put back together — its link names a session this device no
 * longer holds — so the repair takes it out of the queue. Only the child was left in it,
 * and the cloud answered `sets_exercise_session_fkey`. S11 is the cascade that closes that.
 */
async function storeUnrecoverableLegacyPair(healthySessionId: string): Promise<void> {
  await storeLegacyExerciseSession('legacy-exercise-session');
  const legacy = await storage.sync.readSyncRow('session_exercises', 'legacy-exercise-session');
  if (legacy === undefined) throw new Error('the legacy exercise session is not stored');
  // The link is on the row; the date it mirrors is not, and the session it names is not on
  // this device, so no stored fact can finish the row.
  await raw.put('exerciseSessions', { ...legacy.record, sessionId: 'session-not-here' });
  // The owner's set, whose own two links are intact: this is the pushable child of an
  // unexpressible parent — the exact row the foreign key refused.
  await raw.put('sets', {
    id: 'legacy-set',
    exerciseSessionId: 'legacy-exercise-session',
    sessionId: healthySessionId,
    index: 1,
    weightKg: 40,
    targetReps: 8,
    actualReps: 8,
    effort: null,
    discomfort: null,
    confirmedAt: T0,
  });
  await stampAsMigrated('session_exercises', 'legacy-exercise-session');
  await stampAsMigrated('sets', 'legacy-set');
}

describe('T4/S11 an unrecoverable parent takes its children with it', () => {
  it('leaves the sets out of the queue, so the foreign key is never asked', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const healthy = session.exercises[0]!;
    const healthySet = setRecord();
    await storage.sessions.confirmSet(session.id, healthy.id, healthySet);
    await storeUnrecoverableLegacyPair(session.id);

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // S13: the row that used to be offered is not offered at all, so the cloud never
    // answered `insert or update on table "sets" violates foreign key constraint
    // "sets_exercise_session_fkey"` — the message L7 reports.
    expect(database.rejections).toEqual([]);
    expect(database.rows('sets').map((row) => row['id'])).toEqual([`${USER_ID}:${healthySet.id}`]);
    expect(
      result.failures.filter((entry) => entry.table === 'sets' && entry.stage === 'push'),
    ).toEqual([]);

    // S11: the child is named once, in this device's vocabulary — `queue`, never `remote`.
    const cascaded = result.failures.filter((entry) => entry.table === 'sets');
    expect(cascaded).toHaveLength(1);
    expect(cascaded[0]?.stage).toBe('queue');
    expect(cascaded[0]?.message).toBe(
      'legacy-set belongs to legacy-exercise-session, which this device cannot send: not queued',
    );

    // S12: a cascade is not a delete, and the healthy set was delivered.
    expect(await raw.count('sets')).toBe(2);
    expect(
      (await storage.sync.readSyncRow('sets', 'legacy-set'))?.record['exerciseSessionId'],
    ).toBe('legacy-exercise-session');
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).not.toContain('legacy-set');
    expect(result.pushed).toBe(3);

    // S13: the pass after the cascade settles — nothing is accused again, on any table.
    const second = await pushTo(database, { repair: true });
    expect(second.failures).toEqual([]);
    expect(database.rejections).toEqual([]);
  });

  it('cascades once: the next pass writes no op and changes no rev', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const healthy = session.exercises[0]!;
    const healthySet = setRecord({ weightKg: 60 });
    await storage.sessions.confirmSet(session.id, healthy.id, healthySet);
    await storeUnrecoverableLegacyPair(session.id);

    const repair = storage.sync.repairChildRows?.bind(storage.sync);
    expect(repair).toBeDefined();
    const report = await repair!(T0);

    // S11: one sentence per row, naming both rows of the pair.
    const named = report.unrecoverable.map((defect) => `${defect.table}:${defect.rowId}`);
    expect(named).toHaveLength(2);
    expect(named).toContain('session_exercises:legacy-exercise-session');
    expect(named).toContain('sets:legacy-set');

    // S12: nothing deleted, and nothing rewritten.
    const keptSet = await storage.sync.readSyncRow('sets', 'legacy-set');
    expect(keptSet?.sync.rev).toBe(1);
    expect(keptSet?.record['sessionId']).toBe(session.id);
    expect(await raw.count('sets')).toBe(2);
    expect(await raw.count('exerciseSessions')).toBe(2);

    const ops = (await storage.sync.queue().allOps()).map((op) => op.rowId);
    expect(ops).not.toContain('legacy-set');
    expect(ops).not.toContain('legacy-exercise-session');
    // A set whose own parent is recoverable keeps its place in the queue.
    expect(ops).toContain(healthySet.id);

    const before = {
      set: keptSet,
      exerciseSession: await storage.sync.readSyncRow(
        'session_exercises',
        'legacy-exercise-session',
      ),
      ops: await storage.sync.queue().allOps(),
    };

    clock = days(1);
    const second = await repair!(days(1));

    expect(second).toEqual({ repaired: [], unrecoverable: [] });
    expect(await storage.sync.readSyncRow('sets', 'legacy-set')).toEqual(before.set);
    expect(
      await storage.sync.readSyncRow('session_exercises', 'legacy-exercise-session'),
    ).toEqual(before.exerciseSession);
    expect(await storage.sync.queue().allOps()).toEqual(before.ops);
  });
});

/* ------------------------------------------------------------------ T5 / S14-S17 */

/**
 * The residual L9 names, over the real store: a child row whose parent link is intact and
 * whose parent this device will never send — absent from the store, or present only as a
 * tombstone. `needsRepair` never looks at such a parent (it is not missing a field, and a
 * tombstone is skipped), so the set was offered and the cloud answered
 * `sets_exercise_session_fkey` (L8).
 */

/** The owner's set, with both of its own links intact, pointing at `exerciseSessionId`. */
async function storeSet(
  id: string,
  exerciseSessionId: string,
  sessionId: string,
): Promise<void> {
  await raw.put('sets', {
    id,
    exerciseSessionId,
    sessionId,
    index: 1,
    weightKg: 40,
    targetReps: 8,
    actualReps: 8,
    effort: null,
    discomfort: null,
    confirmedAt: T0,
  });
  await stampAsMigrated('sets', id);
}

/** One `exerciseSessions` row with both links, so `needsRepair` has nothing to see. */
async function storeExerciseSession(id: string, sessionId: string): Promise<void> {
  await raw.put('exerciseSessions', {
    id,
    sessionId,
    sessionDate: T0,
    order: 2,
    exerciseId: null,
    exerciseNameSnapshot: 'Prensa',
    prescription: {
      sets: 3,
      repRange: { lowerBound: 6, upperBound: 10 },
      targetRIR: { lowerBound: 1, upperBound: 3 },
      restSeconds: 120,
    },
    recommendation: null,
    decision: null,
    recommendedWeightKg: null,
    usedWeightKg: 40,
    loadDeltaKg: null,
    status: 'done',
    completedAt: T0,
  });
}

describe('T5/S14 a set is never offered for an exercise session the account will not have', () => {
  it('withholds a set whose exercise session is absent, and the rest of the table syncs', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const healthy = session.exercises[0]!;
    const healthySet = setRecord();
    await storage.sessions.confirmSet(session.id, healthy.id, healthySet);
    // L9's first shape: nothing in this store holds the exercise session the set names.
    await storeSet('dangling-set', 'exercise-session-not-here', session.id);

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // S14: the cloud is never asked to accept it, so it answers no foreign key.
    expect(database.rejections).toEqual([]);
    expect(database.rows('sets').map((row) => row['id'])).toEqual([`${USER_ID}:${healthySet.id}`]);

    // S17: one sentence, naming the row, in this device's vocabulary — `queue`, never
    // `remote` (no push or pull stage is involved: the row never left).
    const failures = result.failures.filter((entry) => entry.table === 'sets');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.stage).toBe('queue');
    expect(failures[0]?.message).toBe(
      'dangling-set belongs to exercise-session-not-here, which is not stored on this device: not queued',
    );

    // S16: withholding is not a delete, and a healthy set keeps its op.
    expect(await raw.count('sets')).toBe(2);
    expect((await storage.sync.readSyncRow('sets', 'dangling-set'))?.record['exerciseSessionId']).toBe(
      'exercise-session-not-here',
    );
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).not.toContain(
      'dangling-set',
    );

    // S16/S17: the next pass has nothing to say, on any table.
    const second = await pushTo(database, { repair: true });
    expect(second.failures).toEqual([]);
    expect(database.rejections).toEqual([]);
  });

  it('withholds a set whose exercise session is only a tombstone', async () => {
    const session = workoutSession({ exercises: [] });
    await storage.sessions.create(session);
    // A pull wrote the parent deleted: the row is here, and the account will never accept
    // a child of a row it holds as deleted (and the tombstone itself is not offered).
    await storeExerciseSession('deleted-exercise-session', session.id);
    await raw.put('exerciseSessions', {
      ...(await storage.sync.readSyncRow('session_exercises', 'deleted-exercise-session'))!.record,
      sync: { rev: 4, updatedAt: T0, deletedAt: T0 },
    });
    await storeSet('orphaned-set', 'deleted-exercise-session', session.id);

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    expect(database.rejections).toEqual([]);
    expect(database.rows('sets')).toEqual([]);

    const failures = result.failures.filter((entry) => entry.table === 'sets');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.stage).toBe('queue');
    expect(failures[0]?.message).toBe(
      'orphaned-set belongs to deleted-exercise-session, which is deleted on this device: not queued',
    );

    expect(await raw.count('sets')).toBe(1);
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).not.toContain(
      'orphaned-set',
    );

    const second = await pushTo(database, { repair: true });
    expect(second.failures).toEqual([]);
    expect(database.rejections).toEqual([]);
  });
});

describe('T5/S15 an exercise session is never offered for a session the account will not have', () => {
  it('withholds an exercise session whose session is absent, and its sibling syncs', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const healthy = session.exercises[0]!;
    // Both links present, and the session it names is not on this device: nothing about
    // this row asks the repair for help, which is the gap S15 closes.
    await storeExerciseSession('dangling-exercise-session', 'session-not-here');
    await stampAsMigrated('session_exercises', 'dangling-exercise-session');

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // S15: `session_exercises_session_fkey` is never asked, either.
    expect(database.rejections).toEqual([]);
    expect(database.rows('session_exercises').map((row) => row['id'])).toEqual([
      `${USER_ID}:${healthy.id}`,
    ]);

    const failures = result.failures.filter((entry) => entry.table === 'session_exercises');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.stage).toBe('queue');
    expect(failures[0]?.message).toBe(
      'dangling-exercise-session belongs to session-not-here, which is not stored on this device: not queued',
    );

    expect(await raw.count('exerciseSessions')).toBe(2);
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).not.toContain(
      'dangling-exercise-session',
    );

    const second = await pushTo(database, { repair: true });
    expect(second.failures).toEqual([]);
    expect(database.rejections).toEqual([]);
  });

  it('withholds an exercise session whose session is only a tombstone', async () => {
    // A pull wrote the session deleted. Its own op is long gone, so the cloud holds it as
    // a tombstone and nothing of this pass carries it.
    await raw.put('sessions', {
      id: 'deleted-session',
      planDayId: 'plan-1-0001',
      dayNameSnapshot: 'SENTADILLA / PIERNA',
      scheduledDate: T0,
      startedAt: null,
      endedAt: null,
      phase: { kind: 'normal' },
      status: 'completed',
      deletionPending: false,
      sync: { rev: 3, updatedAt: T0, deletedAt: T0 },
    });
    await storeExerciseSession('tombstoned-parent-exercise-session', 'deleted-session');
    await stampAsMigrated('session_exercises', 'tombstoned-parent-exercise-session');

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    expect(database.rejections).toEqual([]);
    expect(database.rows('session_exercises')).toEqual([]);

    const failures = result.failures.filter((entry) => entry.table === 'session_exercises');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.stage).toBe('queue');
    expect(failures[0]?.message).toBe(
      'tombstoned-parent-exercise-session belongs to deleted-session, which is deleted on this device: not queued',
    );

    expect(await raw.count('exerciseSessions')).toBe(1);
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).not.toContain(
      'tombstoned-parent-exercise-session',
    );

    const second = await pushTo(database, { repair: true });
    expect(second.failures).toEqual([]);
    expect(database.rejections).toEqual([]);
  });
});

/* ------------------------------------------------------------------ T6 / S18-S20 */

/**
 * The owner's store at L11, over the real store: the parent row is present and whole, and
 * its op burned all five attempts in the earlier rounds. `pushable()` filters on
 * `op.attempts < maxAttempts` (`src/cloud/outbox.ts:153`, `DEFAULT_MAX_ATTEMPTS = 5`), so
 * the parent is *queued and never offered*, while the set below it still is — T5's scan
 * sees the parent row in the store and does not withhold the child. The set goes out alone
 * and `sets_exercise_session_fkey` refuses it (L10).
 */

/** The cloud's own sentence for the constraint T3-T5 exist to fix. */
const NOT_NULL_KEY =
  'null value in column "session_id" of relation "session_exercises" violates not-null constraint';

/** A rejection no rewrite of a row can cure: S19 leaves such a parent alone. */
const NOT_OUR_CONSTRAINT = 'permission denied for table session_exercises';

/** Every op the queue holds for one row, oldest rev first. */
async function opsFor(table: SyncTable, rowId: string): Promise<readonly PendingSyncOp[]> {
  const ops = await storage.sync.queue().allOps();
  return ops
    .filter((op) => op.table === table && op.rowId === rowId)
    .toSorted((left, right) => left.rev - right.rev);
}

/** Burns one queued op's retry budget, exactly as `maxAttempts` rejected passes would. */
async function capOp(
  table: SyncTable,
  rowId: string,
  lastError: string,
): Promise<PendingSyncOp> {
  const [op] = await opsFor(table, rowId);
  if (op === undefined) throw new Error(`${table}:${rowId} has no queued op`);
  const capped: PendingSyncOp = { ...op, attempts: DEFAULT_MAX_ATTEMPTS, lastError };
  await storage.sync.queue().putOps([capped]);
  return capped;
}

describe('T6/S18 a capped parent is offered again when a queued child needs it', () => {
  it('restamps the exercise session, and the set reaches the cloud after it', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const parent = session.exercises[0]!;
    const confirmed = setRecord();
    await storage.sessions.confirmSet(session.id, parent.id, confirmed);
    const capped = await capOp('session_exercises', parent.id, NOT_NULL_KEY);

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // S18: the foreign key L10 reports is never asked. The parent was offered again, and
    // dependency order sent it before the child.
    expect(database.rejections).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(database.upserts.map((entry) => entry.table)).toEqual([
      'sessions',
      'session_exercises',
      'sets',
    ]);
    expect(database.rows('session_exercises').map((row) => row['id'])).toEqual([
      `${USER_ID}:${parent.id}`,
    ]);
    expect(database.rows('sets').map((row) => row['id'])).toEqual([`${USER_ID}:${confirmed.id}`]);
    expect(result.pushed).toBe(3);

    // S18: the offer is fresh because the row went through the normal stamped write — one
    // rev above the op that had spent its budget, and that is the rev the wire carries.
    expect(database.rows('session_exercises')[0]?.['rev']).toBe(capped.rev + 1);
  });

  it('writes the restamp through the queue: a new rev and an op with zero attempts (S18)', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const parent = session.exercises[0]!;
    const confirmed = setRecord();
    await storage.sessions.confirmSet(session.id, parent.id, confirmed);
    const capped = await capOp('session_exercises', parent.id, NOT_NULL_KEY);

    const repair = storage.sync.repairChildRows?.bind(storage.sync);
    expect(repair).toBeDefined();
    await repair!(T0);

    const ops = await opsFor('session_exercises', parent.id);
    // One op, not two: the newer rev supersedes the spent one.
    expect(ops).toHaveLength(1);
    expect(ops[0]?.rev).toBe(capped.rev + 1);
    expect(ops[0]?.attempts).toBe(0);
    expect(ops[0]?.lastError).toBeNull();
    // And the row itself took the new rev, so the wire describes what the store holds.
    expect((await storage.sync.readSyncRow('session_exercises', parent.id))?.sync.rev).toBe(
      capped.rev + 1,
    );
    // The child was never touched: it did not have to be.
    expect((await opsFor('sets', confirmed.id)).map((op) => op.rev)).toEqual([1]);
  });

  it('restamps one parent once per pass, however many children need it (S20)', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const parent = session.exercises[0]!;
    await storage.sessions.confirmSet(session.id, parent.id, setRecord({ index: 1 }));
    await storage.sessions.confirmSet(session.id, parent.id, setRecord({ index: 2 }));
    const capped = await capOp('session_exercises', parent.id, NOT_NULL_KEY);

    const repair = storage.sync.repairChildRows?.bind(storage.sync);
    expect(repair).toBeDefined();
    const report = await repair!(T0);

    // S20: two queued children, one restamp, and nothing withheld.
    expect(report).toEqual({ repaired: [], unrecoverable: [] });
    expect((await opsFor('session_exercises', parent.id)).map((op) => op.rev)).toEqual([
      capped.rev + 1,
    ]);
    expect((await storage.sync.readSyncRow('session_exercises', parent.id))?.sync.rev).toBe(
      capped.rev + 1,
    );

    // S20: the next pass finds the offer fresh and writes nothing at all.
    const settled = {
      row: await storage.sync.readSyncRow('session_exercises', parent.id),
      ops: await storage.sync.queue().allOps(),
    };
    expect(await repair!(days(1))).toEqual({ repaired: [], unrecoverable: [] });
    expect(await storage.sync.readSyncRow('session_exercises', parent.id)).toEqual(settled.row);
    expect(await storage.sync.queue().allOps()).toEqual(settled.ops);
  });

  it('leaves a parent capped for a reason this device cannot fix alone (S19)', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const parent = session.exercises[0]!;
    await storage.sessions.confirmSet(session.id, parent.id, setRecord());
    const capped = await capOp('session_exercises', parent.id, NOT_OUR_CONSTRAINT);
    const before = await storage.sync.readSyncRow('session_exercises', parent.id);

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // S19: bounded, not a loop. Not a constraint this device repairs, so no new rev and no
    // fresh budget; the parent keeps what five rejected passes decided.
    expect(await opsFor('session_exercises', parent.id)).toEqual([capped]);
    expect(await storage.sync.readSyncRow('session_exercises', parent.id)).toEqual(before);
    expect(database.rows('session_exercises')).toEqual([]);

    // The child is still offered and the cloud still refuses it: the owner's state is
    // reported honestly instead of being retried forever behind a restamp.
    expect(database.rejections).toEqual([
      'insert or update on table "sets" violates foreign key constraint "sets_exercise_session_fkey"',
    ]);
    expect(result.failures.map((entry) => entry.stage)).toContain('push');
  });

  it('restamps a capped session, so its exercise sessions reach the cloud too (S15 link)', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const child = session.exercises[0]!;
    await storage.sessions.confirmSet(session.id, child.id, setRecord());
    // The same spent op, one level up: `sessions` is the parent of `session_exercises`.
    const capped = await capOp('sessions', session.id, NOT_NULL_KEY);

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    expect(database.rejections).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(database.upserts.map((entry) => entry.table)).toEqual([
      'sessions',
      'session_exercises',
      'sets',
    ]);
    // One restamp per link direction, through the same stamped write.
    expect(database.rows('sessions')[0]?.['rev']).toBe(capped.rev + 1);
    expect(result.pushed).toBe(3);
  });
});

/* ------------------------------------------------------------------ T7 / S21-S24 */

/**
 * The "left open" paragraph of `odd/tasks/sync-failure-diagnosis.md` and L12: after the
 * inserts were cured (T2-T6), the first deletion the owner makes still leaves the device
 * as an op with no values — `deleteStamped` removes the row and queues `{table, rowId,
 * rev}` (`src/storage/sync.ts:205-230`), so the encoder has nothing to send but the id,
 * the owner, the rev and the mark. `sessions.scheduled_date` is `bigint not null`, so the
 * server answers exactly what it answered to the insert before T2.
 *
 * These tests are the same shape as T2's: queue a real deletion through the app-facing
 * path, then read the payload a real push builds through the real encoder.
 */
describe('T7/S21 a deletion reaches the cloud with the row it deletes', () => {
  it('sends the session aggregate with the values it had, then the mark', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    const parent = session.exercises[0]!;
    const confirmed = setRecord();
    await storage.sessions.confirmSet(session.id, parent.id, confirmed);

    // I-5, the owner's own path: flagged first, removed second.
    await storage.sessions.markDeletionPending(session.id);
    await storage.sessions.delete(session.id, {
      confirmation: deleteSessionConfirmation(session.dayNameSnapshot),
    });

    // S23: it is gone from the device, with its sets — that part is not traded away.
    expect(await storage.sessions.byId(session.id)).toBeUndefined();
    expect(await storage.sessions.recent(10)).toEqual([]);
    expect(await raw.count('sessions')).toBe(0);
    expect(await raw.count('exerciseSessions')).toBe(0);
    expect(await raw.count('sets')).toBe(0);

    const queued = await storage.sync.queue().allOps();
    expect(queued.map((op) => `${op.table}:${op.op}`).toSorted()).toEqual([
      'session_exercises:delete',
      'sessions:delete',
      'sets:delete',
    ]);

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // S21: nothing the schema requires is missing, so nothing is refused.
    expect(database.rejections).toEqual([]);
    expect(result.failures).toEqual([]);

    // The session: every not-null column it held, plus the marker that says deleted.
    const sessionRow = database.rows('sessions')[0];
    expect(sessionRow).toMatchObject({
      plan_day_id: session.planDayId,
      day_name_snapshot: session.dayNameSnapshot,
      scheduled_date: T0,
    });
    expect(typeof sessionRow?.['deleted_at']).toBe('string');

    // The child: its two links, and the date it denormalises from its parent.
    const exerciseRow = database.rows('session_exercises')[0];
    expect(exerciseRow).toMatchObject({
      session_id: `${USER_ID}:${session.id}`,
      session_date: T0,
      exercise_name_snapshot: parent.exerciseNameSnapshot,
    });
    expect(typeof exerciseRow?.['deleted_at']).toBe('string');

    // The set: both parents, which is what `sets_exercise_session_fkey` checks.
    const setRow = database.rows('sets')[0];
    expect(setRow).toMatchObject({
      exercise_session_id: `${USER_ID}:${parent.id}`,
      session_id: `${USER_ID}:${session.id}`,
      set_index: confirmed.index,
      weight_kg: confirmed.weightKg,
    });
    expect(typeof setRow?.['deleted_at']).toBe('string');

    // And it went as a deletion, not as an upsert that happens to carry a mark.
    expect(result.pushed).toBe(3);
    expect((await storage.sync.queue().allOps()).map((op) => op.id)).toEqual([]);
  });

  it('sends a deleted exercise with the values it had, not just its id', async () => {
    const library = exercise({ name: 'Prensa' });
    await storage.exercises.save(library);
    await storage.exercises.remove(library.id);

    // Local behaviour is what it was: the row is off the device and off every read.
    expect(await storage.exercises.all()).toEqual([]);
    expect(await storage.exercises.byId(library.id)).toBeUndefined();
    expect(await raw.count('exercises')).toBe(0);

    const database = new FakePostgres();
    const result = await pushTo(database);

    expect(database.rejections).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.pushed).toBe(1);

    // S22, the flat table: `name`, `primary_muscle`, `pattern` and `equipment` are
    // `not null` with no default, so this row is refused unless the values travel.
    const row = database.rows('exercises')[0];
    expect(row).toMatchObject({
      name: 'Prensa',
      primary_muscle: library.primaryMuscle,
      pattern: library.pattern,
      equipment: library.equipment,
      load_increment_kg: library.loadIncrementKg,
      is_custom: library.isCustom,
      is_archived: library.isArchived,
    });
    expect(typeof row?.['deleted_at']).toBe('string');
  });

  it('settles: the acknowledged deletion leaves nothing queued and the next pass writes nothing', async () => {
    const session = workoutSession({ exercises: [exerciseSession()] });
    await storage.sessions.create(session);
    await storage.sessions.confirmSet(session.id, session.exercises[0]!.id, setRecord());
    await storage.sessions.markDeletionPending(session.id);
    await storage.sessions.delete(session.id, {
      confirmation: deleteSessionConfirmation(session.dayNameSnapshot),
    });

    const database = new FakePostgres();
    expect((await pushTo(database, { repair: true })).failures).toEqual([]);
    expect(await storage.sync.queue().allOps()).toEqual([]);

    // S23: a second pass has nothing to offer and nothing to write.
    clock = days(1);
    const second = new FakePostgres();
    const again = await pushTo(second, { repair: true });

    expect(again.pushed).toBe(0);
    expect(again.failures).toEqual([]);
    expect(second.upserts).toEqual([]);
    expect(await storage.sync.queue().allOps()).toEqual([]);
  });
});

/* ------------------------------------------------------------------ T7 / S25 */

/**
 * The same class of bug, one layer up: a deletion queued **without** the values it
 * deletes. That is what every build up to `1d8c8e2` wrote (`src/storage/sync.ts:205-230`
 * before T7), so the owner's device holds such ops the day this ships — and any future
 * path that loses the snapshot produces another one. Sending it asks the cloud to accept a
 * row with a hole in every `not null` column: five rejections, then an op that sits in the
 * queue for good. Withholding names it in this device's words instead.
 */
describe('T7/S25 a deletion with no values is withheld, never sent into a rejection', () => {
  /** An op exactly as the shipped build queued it: no values, and the row already gone. */
  async function queueValuelessDeletion(rowId: string): Promise<PendingSyncOp> {
    const op = pendingOp({ table: 'sessions', rowId, op: 'delete', rev: 3, at: T0 });
    await storage.sync.queue().putOps([op]);
    return op;
  }

  it('names the row with a local sentence, asks the cloud nothing, and keeps the op', async () => {
    const op = await queueValuelessDeletion('deleted-by-an-older-build');

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // No request was even attempted: the rejection is never provoked.
    expect(database.upserts).toEqual([]);
    expect(database.rejections).toEqual([]);
    expect(result.pushed).toBe(0);

    // S25: the failure is this device's, not the cloud's — `stage: 'queue'`, local words.
    expect(result.failures).toEqual([
      {
        stage: 'queue',
        table: 'sessions',
        message:
          'deleted-by-an-older-build has no values for its deletion, so the cloud would reject it: not sent',
      },
    ]);

    // Nothing is invented and nothing is dropped: the op is still here, with the counter
    // the cloud never advanced, because the cloud was never asked.
    expect(await storage.sync.queue().allOps()).toEqual([op]);
  });

  it('says it again on the next pass, and never spends an attempt on it', async () => {
    await queueValuelessDeletion('deleted-by-an-older-build');

    const first = await pushTo(new FakePostgres(), { repair: true });
    clock = days(1);
    const database = new FakePostgres();
    const second = await pushTo(database, { repair: true });

    expect(database.upserts).toEqual([]);
    expect(second.failures).toEqual(first.failures);
    const [kept] = await storage.sync.queue().allOps();
    expect(kept?.attempts).toBe(0);
    expect(kept?.lastError).toBeNull();
  });

  it('does not hold back the rest of the queue: a deletion with its values still goes out', async () => {
    const library = exercise({ name: 'Prensa' });
    await storage.exercises.save(library);
    await storage.exercises.remove(library.id);
    await queueValuelessDeletion('deleted-by-an-older-build');

    const database = new FakePostgres();
    const result = await pushTo(database, { repair: true });

    // The healthy deletion reached the cloud with its values, and was acknowledged.
    expect(database.rejections).toEqual([]);
    expect(result.pushed).toBe(1);
    expect(database.rows('exercises').map((row) => row['name'])).toEqual(['Prensa']);
    expect(result.failures.map((entry) => entry.stage)).toEqual(['queue']);

    // Only the unusable one stays, and only it is named.
    expect((await storage.sync.queue().allOps()).map((op) => op.rowId)).toEqual([
      'deleted-by-an-older-build',
    ]);
  });
});
