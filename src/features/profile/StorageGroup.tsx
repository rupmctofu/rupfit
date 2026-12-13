/**
 * The one destructive operation of the app, with its typed confirmation.
 *
 * docs/data-model.md §10, design-system §2.5 and §7.8. Everything this group used to
 * explain — the inventory rows, the space figure, the recorded answer to
 * `navigator.storage.persist()` and the eviction sentence — was removed on the owner's
 * request (2026-12-13): «muchísimo texto ... que no sirve para absolutamente nada».
 *
 * What stays is the confirmation, because it guards an irreversible action rather than
 * explaining one, and the sentence inside the open card that names what is lost.
 */

import { useState } from 'react';
import { Card, ErrorBanner, TextButton } from '../../design-system';
import { DELETE_ALL_CONFIRMATION, type StoragePort } from '../../storage';
import { deleteGate } from './confirmation';
import { LiveField } from './fields';

export interface StorageGroupProps {
  readonly storage: StoragePort;
  /** Re-reads the screen after the deletion reset the database. */
  readonly onChanged: () => void;
}

export function StorageGroup({ storage, onChanged }: StorageGroupProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const gate = deleteGate(confirmation);

  const remove = (): void => {
    setDeleting(true);
    setError(null);

    void (async () => {
      try {
        // §10: the reset reseeds the exercise library, so the built-in catalogue survives
        // (the seed of `src/core/seed` once it exists; today it is the rows already
        // there). Custom exercises are the owner's data and go with everything else.
        const library = await storage.exercises.all();
        const seed = library.filter((exercise) => !exercise.isCustom);
        await storage.deleteAll({ confirmation, seed });
        setDone(true);
        setOpen(false);
        setConfirmation('');
        onChanged();
      } catch (cause) {
        setError(
          cause instanceof Error
            ? `No se pudieron borrar los datos: ${cause.message}`
            : 'No se pudieron borrar los datos.',
        );
      } finally {
        setDeleting(false);
      }
    })();
  };

  return (
    <section className="profile__section">
      {done ? <p className="ds-body">Datos borrados. La app vuelve a empezar.</p> : null}
      {error === null ? null : <ErrorBanner message={error} />}

      <TextButton align="start" tone={open ? 'quiet' : 'danger'} onClick={() => setOpen(!open)}>
        {open ? 'Cancelar el borrado' : 'Borrar todos los datos'}
      </TextButton>

      {open ? (
        <Card>
          <p className="ds-body">
            Se borra todo: perfil, rutina, sesiones, pesos, actividades y los ejercicios
            propios. La biblioteca de serie se queda. No se puede deshacer, y sin una copia
            exportada no hay vuelta atrás.
          </p>

          <LiveField
            label="Confirmación"
            hint={
              gate === 'ready'
                ? 'Coincide: puedes borrar.'
                : gate === 'wrong'
                  ? `No coincide. Escribe ${DELETE_ALL_CONFIRMATION}.`
                  : `Escribe ${DELETE_ALL_CONFIRMATION} para borrar.`
            }
            hintTone={gate === 'ready' ? 'success' : gate === 'wrong' ? 'danger' : 'muted'}
            value={confirmation}
            capitalise
            onChange={setConfirmation}
          />

          <TextButton align="start" tone="danger" disabled={gate !== 'ready' || deleting} onClick={remove}>
            {deleting ? 'Borrando…' : 'Borrar definitivamente'}
          </TextButton>
        </Card>
      ) : null}
    </section>
  );
}
