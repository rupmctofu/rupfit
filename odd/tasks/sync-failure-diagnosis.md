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
