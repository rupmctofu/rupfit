import { useCallback, useRef, useState } from 'react';
import {
  Banner,
  ErrorBanner,
  PrimaryAction,
  TextButton,
} from '../../design-system';
import { EQUIPMENT_TYPES, type Equipment } from '../../core/domain';
import type { UserProfile } from '../../storage';
import { useAppServices } from '../../app/providers';
import { createProfileId } from './browser-edges';
import { ChipChoices } from './fields';
import { writeStartingPoint } from './starting-point';
import type { SetupGate } from './useSetupGate';
import './onboarding.css';

/** The equipment the artboard assumes ("Plan de 3 días · gimnasio"), as Perfil defaults it. */
const GYM_EQUIPMENT: readonly Equipment[] = ['barbell', 'dumbbell', 'machine', 'cable', 'bodyweight'];

const EQUIPMENT_WORD: Record<Equipment, string> = {
  barbell: 'Barra',
  dumbbell: 'Mancuerna',
  machine: 'Máquina',
  cable: 'Polea',
  bodyweight: 'Peso corporal',
  band: 'Banda',
};

export interface SetupScreenProps {
  readonly gate: SetupGate;
  /** Called once the last write resolved: the shell reloads the gate and lands on Inicio. */
  readonly onDone: () => void;
}

export function SetupScreen({ gate, onDone }: SetupScreenProps): React.ReactElement {
  if (gate.phase === 'loading') {
    // Not a spinner (S3 forbids one for local data) and not the form: a flash of default
    // values over a store that is about to say otherwise would be a lie either way.
    return <div className="setup" aria-busy="true" />;
  }

  if (gate.phase === 'failed') {
    return (
      <div className="setup">
        <h1 className="ds-screen-title">Empecemos</h1>
        <ErrorBanner
          message="No se pudieron leer tus datos. No se ha creado nada."
          onRetry={gate.reload}
        />
      </div>
    );
  }

  if (gate.offer.kind === 'setup') {
    // `noPlan` means a profile exists already (Perfil can write one on its own): the form
    // starts from the stored values and the intro says what is still missing.
    return <SetupForm gate={gate} onDone={onDone} />;
  }

  // The only other state that reaches `#/empezar` is a store that can already train: the
  // decision guarantees a profile and a plan here.
  return <AlreadyStarted gate={gate} onDone={onDone} />;
}

/* ------------------------------------------------------------------- the form */

function SetupForm({ gate, onDone }: SetupScreenProps): React.ReactElement {
  const { storage, clock } = useAppServices();
  const stored = gate.profile;

  // S4: el nombre no se pregunta aquí. La app enseña `OWNER_NAME` y no hay campo que lo
  // cambie —«pon rup y que no sea editable»—, así que el primer arranque escribe el perfil
  // sin nombre y una segunda pasada conserva el que ya hubiera: la fila guardada no se
  // reescribe nunca por esto.
  const [equipment, setEquipment] = useState<readonly Equipment[]>(
    stored?.availableEquipment ?? GYM_EQUIPMENT,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Stable across retries: a failed write must not mint a second id for the same owner.
  const idRef = useRef<string | null>(stored?.id ?? null);

  const toggle = (value: Equipment): void =>
    setEquipment((current) =>
      current.includes(value) ? current.filter((entry) => entry !== value) : [...current, value],
    );

  const submit = useCallback((): void => {
    idRef.current ??= createProfileId(clock.now());
    const profile: UserProfile = {
      id: idRef.current,
      // Sin nombre nuevo: el que hubiera se queda exactamente como estaba (S4).
      displayName: stored?.displayName ?? null,
      // Units and the rest timer are Perfil's, not the first run's (FR-1.1 lists four
      // fields, not six); keeping the stored values means a rerun loses nothing.
      massUnit: stored?.massUnit ?? 'kilograms',
      weightGoal: stored?.weightGoal ?? null,
      weeklyTrainingDays: stored?.weeklyTrainingDays ?? 3,
      availableEquipment: equipment,
      autoStartRestTimer: stored?.autoStartRestTimer ?? false,
    };

    setBusy(true);
    setFailure(null);
    void (async () => {
      const outcome = await writeStartingPoint(storage, profile);
      if (outcome.kind === 'failed') {
        setFailure(outcome.message);
        setBusy(false);
        return;
      }
      setBusy(false);
      onDone();
    })();
  }, [clock, equipment, onDone, storage, stored]);

  const noEquipment = equipment.length === 0;

  return (
    <div className="setup">
      <h1 className="ds-screen-title">Prepara tus rutinas</h1>
      <p className="ds-body ds-body--muted">Pierna, Empuje y Tracción. Movilidad + core es opcional.</p>
      <details className="setup__options">
        <summary>Elegir equipo</summary>
        <ChipChoices
          label="Equipo disponible"
          choices={EQUIPMENT_TYPES.map((value) => ({ value, word: EQUIPMENT_WORD[value] }))}
          selected={equipment}
          onToggle={toggle}
        />
      </details>
      {noEquipment ? <Banner tone="warning" title="Marca al menos un tipo de equipo." /> : null}
      {failure === null ? null : <ErrorBanner message={failure} onRetry={submit} />}
      <PrimaryAction disabled={busy || noEquipment} onClick={submit}>
        {busy ? 'Preparando…' : 'Preparar y entrar'}
      </PrimaryAction>
    </div>
  );
}

/* ------------------------------------------------------- an existing store */

/**
 * `#/empezar` on a store that already trains. The action is additive on purpose: it only
 * writes the seeded rows that are missing, so it cannot duplicate a row (the ids are the
 * seed's) and cannot overwrite a day the owner edited — which is the condition for
 * offering a rerun at all.
 */
function AlreadyStarted({ gate, onDone }: SetupScreenProps): React.ReactElement {
  const { storage } = useAppServices();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [written, setWritten] = useState<readonly string[] | null>(null);

  const stored = gate.profile;

  const complete = useCallback((): void => {
    if (stored === undefined) return;
    setBusy(true);
    setFailure(null);
    void (async () => {
      const outcome = await writeStartingPoint(storage, stored);
      setBusy(false);
      if (outcome.kind === 'failed') {
        setFailure(outcome.message);
        return;
      }
      const additions: string[] = [];
      if (outcome.written.exercises > 0) {
        additions.push(`${String(outcome.written.exercises)} ejercicios`);
      }
      if (outcome.written.planDays > 0) {
        additions.push(`${String(outcome.written.planDays)} días de rutina`);
      }
      setWritten(additions);
      gate.reload();
    })();
  }, [gate, stored, storage]);

  return (
    <div className="setup">
      <h1 className="ds-screen-title">Completar rutinas</h1>
      <p className="ds-body ds-body--muted">Añade solo lo que falta. Tus rutinas guardadas no se cambian.</p>

      {written === null ? null : written.length === 0 ? (
        <Banner tone="info" title="Ya estaba todo." text="No se ha escrito nada nuevo." />
      ) : (
        <Banner tone="info" title="Listo." text={`Se añadieron ${written.join(' y ')}.`} />
      )}

      {failure === null ? null : <ErrorBanner message={failure} onRetry={complete} />}

      <PrimaryAction disabled={busy || stored === undefined} onClick={complete}>
        {busy ? 'Completando…' : 'Completar lo que falte'}
      </PrimaryAction>
      <TextButton align="start" onClick={onDone}>
        Volver a Hoy
      </TextButton>
    </div>
  );
}
