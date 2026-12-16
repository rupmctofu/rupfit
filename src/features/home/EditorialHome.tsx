import { Banner, ErrorBanner, Icon } from '../../design-system';
import type { PlanDay } from '../../storage';
import { planDayIdOfRole } from '../week/week';
import { ExerciseIllustration } from '../session/ExerciseIllustration';
import type { StartNotice } from '../session/startSession';
import { routineDisplayName } from './format';
import { dayArtworkOf } from './todayArtwork';
import './editorial.css';

type RoutineRole = 'leg' | 'upperA' | 'upperB' | 'prep';
const TYPES = [
  { role: 'leg', lift: 'Sentadilla' },
  { role: 'upperA', lift: 'Press banca' },
  { role: 'upperB', lift: 'Peso muerto' },
  { role: 'prep', lift: 'Movilidad' },
] as const;

export interface EditorialRoutine {
  readonly day: PlanDay;
  readonly role: RoutineRole | null;
  readonly title: string;
}

/**
 * Older and current copies can coexist in a synced plan. Show one start button
 * per built-in routine without modifying rows, prescriptions or past sessions.
 */
export function editorialRoutines(
  plan: readonly PlanDay[], suggested: string | null = null,
): readonly EditorialRoutine[] {
  const available = plan.filter((day) => day.items.length !== 0)
    .toSorted((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const canonical = new Map(
    TYPES.map((type) => [type.role, planDayIdOfRole(available, type.role)] as const),
  );
  const priorityOf = (routine: EditorialRoutine): number => {
    if (routine.day.id === suggested) return 2;
    return routine.role !== null && canonical.get(routine.role) === routine.day.id ? 1 : 0;
  };
  const builtIn = new Map<RoutineRole, EditorialRoutine>();
  const custom: EditorialRoutine[] = [];
  for (const day of available) {
    const title = routineDisplayName(day.name);
    const type = TYPES.find((entry) => canonical.get(entry.role) === day.id || entry.lift === title);
    const routine = { day, role: type?.role ?? null, title: type?.lift ?? title };
    if (type === undefined) {
      custom.push(routine);
      continue;
    }
    const previous = builtIn.get(type.role);
    if (previous === undefined || priorityOf(routine) > priorityOf(previous)) {
      builtIn.set(type.role, routine);
    }
  }
  return [...builtIn.values(), ...custom].toSorted((a, b) => a.day.order - b.day.order);
}
export function featuredRoutine(
  routines: readonly EditorialRoutine[], suggested: string | null,
): EditorialRoutine | null {
  const strength = routines.filter((routine) => routine.role !== 'prep');
  return strength.find((routine) => routine.day.id === suggested) ??
    strength.find((routine) => routine.role === 'upperA') ?? strength[0] ?? null;
}

function RoutineTile({ routine, isFeatured, recommend, busy, onStart }: {
  readonly routine: EditorialRoutine;
  readonly isFeatured: boolean;
  readonly recommend: boolean;
  readonly busy: boolean;
  readonly onStart: (id: string) => void;
}): React.ReactElement {
  const art = dayArtworkOf(routine.day);
  return (
    <button
      type="button" className={'editorial-tile' + (isFeatured ? ' editorial-tile--featured' : '') +
        (routine.role === 'prep' ? ' editorial-tile--optional' : '')}
      onClick={() => onStart(routine.day.id)} disabled={busy}
      aria-label={'Empezar ' + routine.title + (routine.role === 'prep' ? ', opcional' : '')}
    >
      {art === null || routine.role === 'prep' ? null : <span className="editorial-tile__art" aria-hidden="true">
        <ExerciseIllustration illustration={art.illustration} label={art.label} />
      </span>}
      <span className="editorial-tile__copy">
        <span className="editorial-tile__title">{routine.title}</span>
      </span>
      {recommend ? <span className="editorial-tile__recommend">Sugerida</span> : null}
      <Icon name="chevronRight" className="editorial-tile__arrow" size={22} />
    </button>
  );
}

export function EditorialHome({
  plan, suggested, openWorkout, busy, notice, onStart, onRetry, onResume, lostData,
}: {
  readonly plan: readonly PlanDay[];
  readonly suggested: string | null;
  readonly openWorkout: string | null;
  readonly busy: boolean;
  readonly notice: StartNotice | null;
  readonly onStart: (id: string) => void;
  readonly onRetry: () => void;
  readonly onResume: () => void;
  readonly lostData: boolean;
}): React.ReactElement {
  const routines = editorialRoutines(plan, suggested);
  const featured = featuredRoutine(routines, suggested);
  return (
    <div className="editorial-home">
      <header className="editorial-home__header">
        <span className="editorial-wordmark">RUPFIT</span>
        <span className="editorial-eyebrow">Entrenar</span>
      </header>
      <h1 className="editorial-home__title">{openWorkout === null ? 'Elige tu sesión' : 'Sigue tu entreno'}</h1>
      {notice === null ? null : (
        notice.tone === 'danger'
          ? <ErrorBanner message={notice.message} {...(notice.retry ? { onRetry } : {})} />
          : <Banner tone="warning" title={notice.message}
              {...(notice.profile ? { action: { label: 'Abrir ajustes', onClick: () => { window.location.hash = '#/perfil'; } } } : {})}
            />
      )}
      {!lostData ? null : <Banner tone="danger" title="No se encontraron tus datos guardados."
        action={{ label: 'Importar copia', onClick: () => { window.location.hash = '#/perfil'; } }} />}
      {openWorkout === null ? (
        <div className="editorial-home__mosaic" aria-label="Rutinas disponibles" aria-busy={busy}>
          {featured === null ? null : <RoutineTile routine={featured} isFeatured
            recommend={featured.day.id === suggested} busy={busy} onStart={onStart} />}
          {routines.filter((routine) => routine !== featured).toSorted(
            (a, b) => Number(a.role === 'prep') - Number(b.role === 'prep'),
          ).map((routine) => <RoutineTile key={routine.day.id} routine={routine}
            isFeatured={false} recommend={false} busy={busy} onStart={onStart} />)}
        </div>
      ) : (
        <button type="button" className="editorial-tile editorial-tile--featured editorial-tile--resume" onClick={onResume}>
          <span className="editorial-tile__copy"><span className="editorial-eyebrow">{routineDisplayName(openWorkout)}</span>
            <span className="editorial-tile__title">Continuar entreno</span></span>
          <Icon name="chevronRight" className="editorial-tile__arrow" size={22} />
        </button>
      )}
      <span className="ds-visually-hidden" role="status">{busy ? 'Abriendo entreno' : ''}</span>
      {routines.length !== 0 || openWorkout !== null ? null : (
        <p>No hay rutinas con ejercicios todavía. <a href="#/entrenar">Abrir rutinas</a></p>
      )}
      <a className="editorial-home__secondary" href="#/inicio/agenda">Agenda semanal</a>
    </div>
  );
}
