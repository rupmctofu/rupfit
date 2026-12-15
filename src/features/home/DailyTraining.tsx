import { useEffect, useState } from 'react';
import { useAppServices } from '../../app/providers';
import { Banner, ErrorBanner, Icon, PrimaryAction } from '../../design-system';
import type { PlanDay, StoragePort, WorkoutSession } from '../../storage';
import { ExerciseIllustration } from '../session/ExerciseIllustration';
import { nextPlanDay } from '../session/start';
import { SESSION_HASH, useStartSession, type StartActionState } from '../session/startSession';
import { dayArtworkOf } from './todayArtwork';
import './daily-training.css';

const ROUTINES = [
  { id: 'seed-day-leg', title: 'Pierna', key: 'leg', names: /\bpiernas?\b/i },
  { id: 'seed-day-torso-a', title: 'Empuje', key: 'push', names: /\bempuje\b/i },
  { id: 'seed-day-torso-b', title: 'Tracción', key: 'pull', names: /\btraccion\b/i },
  { id: 'seed-day-fisico', title: 'Movilidad + core', key: 'mobility', names: /\b(movilidad|fisico)\b/i },
] as const;

export interface DailyTrainingData {
  readonly plan: readonly PlanDay[];
  readonly recent: readonly WorkoutSession[];
  readonly active: WorkoutSession | undefined;
}

export function dailyRoutines(plan: readonly PlanDay[], recent: readonly WorkoutSession[]) {
  // IDs keep custom edits and renames intact; the titles are navigation labels, not writes.
  const routines = ROUTINES.map((info) => ({
    ...info,
    day: plan.find((day) => day.id === info.id) ??
      plan.find((day) => info.names.test(day.name.normalize('NFD').replace(/\p{Diacritic}/gu, ''))),
  }));
  const rotation = (['leg', 'pull', 'push'] as const).flatMap((key, order) => {
    const day = routines.find((routine) => routine.key === key)?.day;
    return day === undefined || day.items.length === 0 ? [] : [{ ...day, order }];
  });
  const recommended = nextPlanDay(rotation, recent)?.id ?? null;
  return { routines, recommended };
}

async function readDailyTraining(storage: StoragePort): Promise<DailyTrainingData> {
  await storage.open();
  const [plan, recent, active] = await Promise.all([
    storage.plan.all(), storage.sessions.recent(12), storage.sessions.inProgress(),
  ]);
  return { plan, recent, active };
}

export function DailyTrainingView({
  data,
  start,
  resume,
}: {
  readonly data: DailyTrainingData;
  readonly start: StartActionState;
  readonly resume: () => void;
}): React.ReactElement {
  const { routines, recommended } = dailyRoutines(data.plan, data.recent);
  const [chosen, setChosen] = useState<string | null>(null);
  const selection = chosen ?? recommended ??
    routines.find((routine) => (routine.day?.items.length ?? 0) > 0)?.day?.id ?? null;
  const selectedRoutine = routines.find((routine) => routine.day?.id === selection);
  const selectRoutine = (id: string): void => {
    start.dismiss();
    setChosen(id);
  };
  return (
    <div className="daily-training">
      <header className="daily-training__header">
        <img src={`${import.meta.env.BASE_URL}logo-lockup.svg`} alt="Rupfit" width={104} height={39} />
      </header>
      <div className="daily-training__body">
        {data.active === undefined ? (
          <>
            <h1 className="daily-training__title">Entrena hoy</h1>
            <fieldset className="daily-training__grid">
              <legend className="daily-training__sr">Elige una rutina</legend>
              {routines.map(({ day, key, title }) => {
                const picture = dayArtworkOf(day ?? null);
                const count = day?.items.length ?? 0;
                const current = day !== undefined && day.id === selection;
                const suggested = day !== undefined && day.id === recommended;
                return (
                  <div className="daily-training__choice" key={key}>
                    <input
                      type="radio"
                      name="daily-routine"
                      id={`daily-${key}`}
                      checked={current}
                      disabled={start.busy || day === undefined || count === 0}
                      onChange={() => { if (day !== undefined) selectRoutine(day.id); }}
                    />
                    <label className="daily-training__tile" htmlFor={`daily-${key}`}>
                      <span className="daily-training__tile-top">
                        {suggested ? <span className="daily-training__badge">Recomendada</span> : null}
                        {key === 'mobility' ? <span className="daily-training__badge">Opcional</span> : null}
                        <span className="daily-training__mark" aria-hidden="true">
                          {current ? <Icon name="check" size={15} /> : null}
                        </span>
                      </span>
                      <span className="daily-training__art" aria-hidden="true">
                        {picture === null ? <Icon name="train" size={42} /> :
                          <ExerciseIllustration illustration={picture.illustration} label={picture.label} />}
                      </span>
                      <strong>{title}</strong>
                      <small>{count === 0 ? 'Sin ejercicios' : `${count} ${count === 1 ? 'ejercicio' : 'ejercicios'}`}</small>
                    </label>
                  </div>
                );
              })}
            </fieldset>
            {routines.some((routine) => routine.day === undefined) ? (
              <a className="daily-training__manage" href="#/empezar">Completar mis rutinas</a>
            ) : null}
          </>
        ) : (
          <section className="daily-training__active">
            <h1 className="daily-training__title">Entreno en curso</h1>
            <p>{routines.find((routine) => routine.day?.id === data.active?.planDayId)?.title ??
              data.active.dayNameSnapshot}</p>
          </section>
        )}
      </div>
      <div className="daily-training__dock">
        {start.notice === null ? null : start.notice.tone === 'danger' ? (
          <ErrorBanner message={start.notice.message} {...(start.notice.retry ? { onRetry: start.retry } : {})} />
        ) : (
          <Banner tone="warning" title={start.notice.message} {...(start.notice.profile
            ? { action: { label: 'Abrir ajustes', onClick: () => { window.location.hash = '#/perfil'; } } }
            : {})} />
        )}
        <PrimaryAction
          icon="play"
          disabled={start.busy || (data.active === undefined && selection === null)}
          onClick={() => { if (data.active !== undefined) resume(); else start.start(selection); }}
        >
          {start.busy ? 'Abriendo…' : data.active !== undefined ? 'Continuar entreno' :
            selectedRoutine === undefined ? 'Empezar entreno' :
              `Empezar: ${selectedRoutine.title}`}
        </PrimaryAction>
      </div>
    </div>
  );
}

export function DailyTraining(): React.ReactElement {
  const { storage, clock } = useAppServices();
  const start = useStartSession({ storage, clock });
  const [data, setData] = useState<DailyTrainingData | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void readDailyTraining(storage).then(
      (value) => { if (!cancelled) setData(value); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [storage, attempt]);
  if (failed) {
    return <ErrorBanner message="No se pudieron abrir tus rutinas." onRetry={() => {
      setFailed(false);
      setAttempt((value) => value + 1);
    }} />;
  }
  if (data === null) return <p className="ds-meta" role="status">Abriendo tus rutinas…</p>;
  return <DailyTrainingView data={data} start={start} resume={() => { window.location.hash = SESSION_HASH; }} />;
}
