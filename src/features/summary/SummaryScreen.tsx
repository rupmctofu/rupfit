/**
 * Workout details as actually recorded: three totals, exercises, and records on demand.
 * SummaryEntry owns the storage reads and any pending finish; this screen only renders.
 */
import { Fragment, useState } from 'react';
import {
  Card,
  Chip,
  DataRow,
  ErrorBanner,
  Icon,
  Numeral,
  PrimaryAction,
  SectionLabel,
} from '../../design-system';
import { formatDayName } from '../home/format';
import type { SummaryExerciseView, SummaryView } from './selectors';
import './summary.css';

export interface SummaryScreenProps {
  readonly view: SummaryView;
  /** `Hecho`: closes the sheet, and the open session with it. */
  readonly onDone: () => void;
  /** A write that failed, in Spanish, with `Reintentar` as the way out. */
  readonly error?: string | null | undefined;
  readonly onRetry?: (() => void) | undefined;
  /** `Hecho` is closing the session: a second tap must not open a second write. */
  readonly busy?: boolean | undefined;
  /** The demo strip, when the screen is reviewed with fixtures. */
  readonly topSlot?: React.ReactNode;
}

/** `1 ejercicio` / `4 ejercicios` — the length of the list under the label. */
function exerciseCountLabel(count: number): string {
  return count === 1 ? '1 ejercicio' : `${String(count)} ejercicios`;
}

function ExerciseRow({ row }: { readonly row: SummaryExerciseView }): React.ReactElement {
  const [open, setOpen] = useState(false);

  return (
    <Fragment>
      <DataRow
        className="summary__row"
        icon={row.icon}
        title={row.name}
        subtitle={row.subtitle}
        value={row.volume}
        valueUnit="kg"
        onSelect={() => setOpen((value) => !value)}
        selectLabel={`${row.name}. ${row.subtitle}. ${row.volume} kg. ${
          open ? 'Ocultar las series' : `Ver ${String(row.sets.length)} series`
        }`}
      />
      {open ? (
        <ul className="summary__sets" aria-label={`Series de ${row.name}`}>
          {row.sets.length === 0 ? (
            <li className="ds-caption">No se registró ninguna serie.</li>
          ) : (
            row.sets.map((set) => (
              <li key={set.label} className="summary__set">
                <span className="ds-caption">{set.label}</span>
                <span className="summary__set-figure">{set.detail}</span>
              </li>
            ))
          )}
        </ul>
      ) : null}
    </Fragment>
  );
}

export function SummaryScreen({
  view,
  onDone,
  error,
  onRetry,
  busy = false,
  topSlot,
}: SummaryScreenProps): React.ReactElement {
  const dayName = formatDayName(view.dayName);
  const completed = view.status === 'completed';
  const metrics = [
    { label: 'Series', value: view.totals.series },
    { label: 'Duración', value: view.totals.duration ?? '—' },
    { label: 'Volumen', value: view.totals.volume, unit: 'kg' },
  ] as const;

  return (
    <div className="summary">
      {/* The demo strip lives inside the sheet, not above it, and brings its own
          gutter so the pinned `Hecho` can span the full width. */}
      {topSlot === undefined ? null : <div className="summary__top">{topSlot}</div>}

      <div className="summary__scroll">
        <header className="summary__head">
          <span className={`summary__status${completed ? ' summary__status--completed' : ''}`}>
            <Icon name={completed ? 'check' : 'clock'} size={38} />
          </span>
          <h1 className="ds-screen-title">{completed ? 'Entreno completado' : view.title}</h1>
          <p className="ds-meta">{dayName} · {view.eyebrow}</p>
        </header>

        {error === undefined || error === null ? null : <ErrorBanner message={error} onRetry={onRetry} />}

        <dl className="summary__metrics" aria-label="Totales de la sesión">
          {metrics.map((metric) => (
            <div className="summary__metric" key={metric.label}>
              <dt className="ds-caption">{metric.label}</dt>
              <dd>
                <Numeral value={metric.value} unit={'unit' in metric ? metric.unit : undefined} size="metric-small" />
              </dd>
            </div>
          ))}
        </dl>
        {view.note === null ? null : <p className="ds-caption">{view.note}</p>}

        {/* The records of the day, with a treatment of their own: the mark at the title role,
            the day it happened beside the word, and the only comparison the app computes
            (`Antes: 90 kg`, from `previousBest`) as the caption. No percentage, no delta
            against another session, no invented "mejora". */}
        {view.records.length === 0 ? null : (
          <details className="summary__records">
            <summary className="ds-caption">{view.records.length === 1 ? '1 récord' : `${view.records.length} récords`}</summary>
            <Card padding="list">
              {view.records.map((record, index) => (
                <Fragment key={record.line}>
                  {index === 0 ? null : <div className="ds-hairline" />}
                  <div
                    className="summary__record"
                    role="group"
                    aria-label={`Récord · ${record.exerciseName}`}
                  >
                    <div className="summary__record-head">
                      <Chip tone="accent" dot>
                        RÉCORD
                      </Chip>
                      <span className="ds-meta">{record.when}</span>
                    </div>
                    <p className="summary__record-line">{record.line}</p>
                    <p className="ds-caption">{record.detail}</p>
                  </div>
                </Fragment>
              ))}
            </Card>
          </details>
        )}

        <div className="summary__group">
          <div className="summary__group-head">
            <SectionLabel>Ejercicios</SectionLabel>
            <span className="ds-caption">{exerciseCountLabel(view.exercises.length)}</span>
          </div>
          <Card padding="list">
            {view.exercises.map((row) => (
              <ExerciseRow key={row.id} row={row} />
            ))}
          </Card>
        </div>
      </div>

      {/* The one action of the sheet stays where the thumb is, whatever the length of
          the read-out above it. */}
      <div className="summary__bar">
        <PrimaryAction disabled={busy} onClick={onDone}>Volver a Inicio</PrimaryAction>
      </div>
    </div>
  );
}
