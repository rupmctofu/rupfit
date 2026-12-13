# Sync failure diagnosis — show what the cloud actually answered

The account card can only say «La nube rechazó parte de la sincronización.» because the
sync engine records `reason: 'remote'` and throws the server's message away. The owner has
never had a successful sync («Última sincronización correcta: todavía ninguna») and there is
no way to tell a permission problem from a shape problem from a constraint problem. This
feature keeps the first failure of the pass and prints it, so the next report carries the
answer.

## Specs

**S1.** When the sync phase is `failed` and the reason is `remote`, the card shows one extra
muted line with the first failure of the pass, in the form
`<stage> <tabla>: <mensaje>` — exactly the values `SyncFailure` already carries
(`stage`, `table`, `message`). When `table` is `null`, the line is `<stage>: <mensaje>`.

**S2.** Nothing else about the card changes: the five state words
(`Sincronizado`, `Sin conexión`, `Sincronizando…`, `N cambios pendientes`,
`Error de sincronización`), their sentences, their tones, `Reintentar` and `Sincronizar
ahora` keep their exact behaviour and copy. The new line is an addition under the existing
detail, never a replacement.

**S3.** The line is shown only when there is something to show: phase `failed` with a
captured failure. Any other phase, or a failure with no message, renders nothing — no
empty paragraph, no placeholder.

**S4.** The captured failure never outlives its error: the line disappears as soon as the
phase stops being `failed`.

## Tasks

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T1 | S1-S4 | `src/cloud/useSync.ts` state + view, `src/features/profile/account-sync.ts` helper, `src/features/profile/AccountGroup.tsx` line, with tests | — |

## Log

**L1 (owner, 2026-12-13):** «he actualizado, sale el mansaje de que la sincronizacion no
funciona» — screenshot shows `Cuenta en uso roberto.v.lopez@gmail.com`, `Error de
sincronización`, detail «La nube rechazó parte de la sincronización. Lo que has guardado
sigue aquí.», and «Última sincronización correcta: todavía ninguna».

**L2 (parent, ruled out with evidence):** the Supabase project is alive and configured in
the served bundle; every sync table exists (401 from PostgREST = present, RLS blocks
anon); the keyset filter the new pull sends parses (with and without quoted timestamps);
the code's columns are a subset of the migration's columns; every table declares
`id text primary key`, so `upsert ... on conflict (id)` is valid; the migrations grant to
`authenticated` and carry `using (auth.uid() = user_id)` policies; the push sends
`user_id` from the session. The remaining cause is server-side content (a constraint, a
foreign-key order, or a live schema that drifted from the migrations) and cannot be named
without the message the engine discards.

**L3 (owner, 2026-12-13) — the card shows the server's message, and it names the row:**
`push session_exercises: session_exercises: null value in column "session_id" of relation
"session_exercises" violates not-null constraint`.

**L4 (parent, from L3):** `encodeRow` (`src/cloud/remote.ts`) omits a field whose value is
`undefined`, so Postgres reports the absent column as a `null` violation. `COLUMNS`,
`PARENT_FIELDS` and `SYNCED_FIELDS` (`src/cloud/apply.ts:96-108`) all name
`session_exercises.sessionId`, and the stored row shape has it
(`src/storage/records.ts:245`), the repository writes it (`src/storage/repositories/
sessions.ts:107`), and `maintenance.ts:31` already assumes it. So either a write path stores
the row without it, or stores `null`, or rows written by an older build predate the field.
Guessing is not allowed: reproduce it through the real store and the real push path.

## T2 — the child rows reach the cloud with their parent

**S5.** Pushing the session aggregate (a `sessions` row, its `session_exercises`, its `sets`)
sends `session_id` as a non-null string on every child row — the parent's local id, and
`session_id` on a `sets` row equals its `exercise_session_id`'s parent. `session_date` is
present on `session_exercises`.

**S6.** A child row stored without that link is treated as a defect in this device, not as
something to send: the push must not send a row that the schema will reject. Whatever the
repair is, it is local, explicit and tested.

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T2 | S5, S6 | reproduce with the real store (`fake-indexeddb`) through `writeStamped` → outbox → `encodeRow`, then fix the cause | — |

**L5 (worker, T2):** hypothesis (b) proven, (a) refuted: fresh writes always carry the links
(`src/storage/mappers.ts:240-304`); legacy rows do not, and `migrateHistory`
(`src/cloud/migrate.ts:257-296`) stamps and queues whatever the store holds without a shape
check. T2 now withholds such a row instead of sending it into the not-null violation.

**L6 (parent, decision):** withholding alone leaves the owner where he started — the card
stays in error and the count keeps the legacy row visible — so the rows must be **repaired**
on this device. The parent is the data: a set carries `sessionId` and `exerciseSessionId`
(`src/storage/records.ts:245,285`), which is exactly the pointer a legacy child row lost, and
the parent session carries `scheduledDate`, which is what `session_date` mirrors.

## T3 — the legacy child rows get their parent back

**S7.** On the owner's device, a stored `exerciseSessions` row that lacks `sessionId` (or
`session_date`) is repaired from what the store still knows: the `sessionId` of any `sets`
row whose `exerciseSessionId` is that row's id, and the parent session's `scheduledDate`.
The repair is local, runs before the row is offered for push, and goes through the normal
stamped write so the row is queued once with a higher `rev`.

**S8.** A legacy row with no set and no recoverable parent is not invented and not silently
dropped: it is withheld from the queue with one explicit sentence naming it, and it never
counts as a cloud rejection (`reason` is the local one, not `remote`). One row, one
sentence; the rest of the table syncs.

**S9.** A repaired row is never repaired twice: the second pass finds it whole and leaves it
alone (same `rev`, no new op).

**S10.** The repair changes nothing about a healthy store: no write, no op, no extra pass.

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T3 | S7-S10 | a local repair over the real store, called before the push offers the table, with `fake-indexeddb` tests | — |

**L7 (owner, 2026-12-13, after T2+T3 shipped):** the error moved table, which is the proof
T3 works where it could: `push sets: sets: insert or update on table "sets" violates foreign
key constraint "sets_exercise_session_fkey"`. The session_exercises rows that could be
repaired reached the cloud; what is left is a `sets` row whose `exercise_session_id` names an
exercise session that T3 found unrecoverable and took out of the queue — so the child was
still offered and the cloud refused it by foreign key. This is the cascade the T3 handoff
flagged as not done, and L7 is the evidence that it is needed.

## T4 — an unrecoverable parent takes its children with it

**S11.** When the repair cannot recover a stored `exerciseSessions` row, every `sets` row
whose `exerciseSessionId` is that row is taken out of the queue with it and named in the same
local vocabulary — one sentence per row, never a cloud rejection. The cloud must not be asked
to accept a child whose parent this device cannot express.

**S12.** A cascade is not a delete: both rows stay in the store, the sets whose parent *is*
recoverable keep their place in the queue, and a second pass writes nothing new (idempotent).

**S13.** The next pass after a cascade settles: no `remote` failure remains for that table,
so the card can reach a state the owner can read — even if it still counts the withheld rows
as pending.

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T4 | S11-S13 | extend `repairChildRows` in `src/storage/maintenance.ts`, reproduce the FK with a fake Postgres over the real store | — |

**L8 (owner, 2026-12-13, after T4 shipped):** the same rejection persists —
`push sets: insert or update on table "sets" violates foreign key constraint
"sets_exercise_session_fkey"`.

**L9 (parent, reading the push):** `withheld` in `pushRows` is a pass-level map and
`groupByTable` preserves first-seen order, so the cascade already spans tables within one
pass. The set's parent is therefore **not offered at all**: the repair only inspects rows
that are missing a field (`needsRepair`, maintenance.ts:88, which skips tombstones) and only
cascades from an *unrecoverable* parent. A `sets` row whose `exerciseSessionId` names a row
that is absent from the store, or present only as a tombstone, is never examined and is
offered to a cloud that will never have its parent. That is the residual the T4 handoff
listed as "could not construct through an app path" — the owner's device constructs it.

## T5 — a child is never offered for a parent the account will not have

**S14.** Before a push offers `sets`, every `sets` row is resolved against the store: a row
whose `exerciseSessionId` names an `exerciseSessions` row that is **absent** or is a
**tombstone** is taken out of the queue and named in one local sentence. The cloud is never
asked to accept it.

**S15.** The same rule applies to `session_exercises.session_id` against `sessions`, so the
next table cannot repeat the failure.

**S16.** The rule only withholds: nothing is deleted, a set whose parent is healthy keeps its
op, and a second pass writes nothing.

**S17.** A withheld row never reports as a cloud rejection: `stage: 'queue'`, local
vocabulary, one sentence per row.

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T5 | S14-S17 | extend the repair's scan in `src/storage/maintenance.ts`; reproduce with the fake Postgres that already answers the real FK names | — |

**L10 (owner, 2026-12-13):** the phone runs `7cf47c6` — confirmed on the card — and the
rejection is still `sets_exercise_session_fkey`. So the build is not the variable.

**L11 (parent):** `outbox.ts:153` offers only `op.attempts < maxAttempts` (`DEFAULT_MAX_ATTEMPTS
= 5`, `src/cloud/types.ts:122`). The `session_exercises` parent accumulated its five failures
during the earlier rounds: it is **in the queue, no longer offered**. T5 sees its row in the
store, so the child is not withheld as an orphan; the `sets` row goes out alone and the foreign
key refuses it. T3's repair gives a repaired row a fresh op (`writeStamped` → new `rev` →
`attempts: 0`, `outbox.ts:124`), but a row that needed no repair kept its dead op.

## T6 — a capped parent is offered again when a queued child needs it

**S18.** Before a push, a queued child whose parent row is present but whose parent op has
used up its attempts is given a fresh offer: the parent is restamped through the normal write,
so it gets a new `rev` and an op with `attempts: 0`, and dependency order sends it before the
child.

**S19.** The restamp is bounded, not a loop: it happens only when the parent's last error
names a constraint this device had to fix (`not-null` / `foreign key`). A parent rejected for
any other reason is left alone rather than retried forever.

**S20.** One restamp per parent per pass, no duplicate ops, and a healthy store is untouched.

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T6 | S18-S20 | `src/storage/maintenance.ts` + the queue read it already does; reproduce with a capped parent op over the real store | — |

**L12 (owner, 2026-12-13) — closed:** «ahora si funcionó». The account synced on the build
stamped `1d8c8e2` (`assets/index-BBhIQ19o.js`), after the pass that re-offered the parent whose
op had spent its five attempts. Six commits in total: `c891660` (the card shows the server's
message), `20aab39` (withhold what this device cannot express + repair the legacy link),
`13995cf` (an unrecoverable parent takes its sets), `9319fd4` (a child is never offered for a
parent the account cannot have), `7cf47c6` (the version row names the build), `1d8c8e2` (a
parent that ran out of attempts is offered again). 1255 tests in 82 files.

**Left open, not part of this feature:** a `delete` op still sends only
`{id, user_id, rev, deleted_at}` (`src/storage/sync.ts:205-230`), so it omits every not-null
column and will fail on `sessions.scheduled_date` the first time the owner deletes a session.
The rows withheld by T3/T4/T5 stay on the device, namable but not pruned; purging them needs
the owner's say-so.

## T7 — a deletion reaches the cloud with the row it deletes

**S21.** A queued `delete` op is pushed with every value the row had, so the cloud receives a
complete row plus `deleted_at`. It must not be pushed as `{id, user_id, rev, deleted_at}` alone:
`sessions.scheduled_date`, `session_exercises.session_date` and the other `not null` columns are
not defaulted, so the server rejects the deletion exactly as it rejected the insert.

**S22.** Which table is exercised first is not the point: the rule is the mechanism, checked on
the session aggregate (a `sessions` row and its `session_exercises`) and on one flat table.

**S23.** Local behaviour does not become worse: a deleted session still disappears from every
screen, its sets still go with it, and a second pass queues nothing new.

**S24.** Nothing else changes: an `upsert` payload is byte-identical to today's, the guards
(T2-T6) keep their tests, and the `delete` path keeps its existing "a tombstone queues no
deletion" rule.

| ID | Specs | Route | Commit |
| --- | --- | --- | --- |
| T7 | S21-S24 | the values a delete sends, proved through the real store and the real encoder | — |

**L13 (worker, T7):** the defect is reproduced verbatim through the real store and encoder —
`null value in column "scheduled_date" of relation "sessions"` on a real deletion, and
`null value in column "name" of relation "exercises"` on a flat table. The mechanism needs the
row's values to travel with the op, i.e. one optional field on `PendingSyncOp`
(`src/storage/records.ts:157-166`). The tombstone alternative was probed and rejected: T5's
withhold scan then sees the children's parent as deleted and dequeues their deletions, so the
cloud never learns they were deleted; it also leaves every deleted row on disk forever.

**S25.** A `delete` op that carries no values — queued by an already-shipped build, or by any
path that loses the snapshot — is withheld rather than sent into a rejection that fails its
attempts and then sits: named once in the local vocabulary, `stage: 'queue'`, never `remote`.
