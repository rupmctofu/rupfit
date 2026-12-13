/*
 * Resumen — what the session actually was (design-system §8).
 *
 * The composition, in reading order (T10): the eyebrow and the display title, the totals of
 * the session as the protagonist (volume as a figure, the prescription against what happened,
 * the duration), the records of the day with a treatment of their own, the per-exercise
 * read-out with its sets on demand, and one `Hecho` pinned at the bottom of the sheet so the
 * read-out can grow without moving it.
 *
 * The screen is presentational: `summaryViewOf` derives every number from the stored
 * aggregate, and `SummaryEntry` owns the reads and the one write (`sessions.finish`,
 * only for a session that is still open). No `Date.now()`, no port here — and T10 added no
 * figure that `summaryViewOf` does not already return (S6): the volume, the series against
 * the prescription, the duration, the records and the `Antes: …` comparison of each record
 * are all fields of `SummaryView`, and the one count beside `Ejercicios` is the length of
 * the list under it.
 */

import { Fragment, useRef, useState } from 'react';
import {
  Card,
  Chip,
  DataRow,
  EmptyState,
  ErrorBanner,
  Icon,
  Numeral,
  PrimaryAction,
  SectionLabel,
  TextButton,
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
  const detailsRef = useRef<HTMLDivElement>(null);
  const completed = view.status === 'completed';
  const metrics = [
    { label: 'Duración', value: view.totals.duration ?? '—', icon: 'clock' },
    { label: 'Series', value: view.totals.series, icon: 'dumbbell' },
    { label: 'Volumen', value: view.totals.volume, unit: 'kg', icon: 'chart' },
    { label: 'Récords', value: String(view.records.length), icon: 'check' },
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
          <h1 className="ds-screen-title">{completed ? '¡Entrenamiento completado!' : view.title}</h1>
          <p className="ds-meta">{dayName} · {view.eyebrow}</p>
        </header>

        {error === undefined || error === null ? null : <ErrorBanner message={error} onRetry={onRetry} />}

        <dl className="summary__metrics" aria-label="Totales de la sesión">
          {metrics.map((metric) => (
            <div className="summary__metric" key={metric.label}>
              <dt className="ds-caption">{metric.label}</dt>
              <dd>
                <Icon name={metric.icon} size={21} />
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
          <div className="summary__group">
            <SectionLabel>Récords de la sesión</SectionLabel>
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
          </div>
        )}

        {/* A session without a mark is normal, so the sentence is reassurance and not a
            missing feature: no box, no action, nothing to fix. */}
        {view.noRecords === null ? null : (
          <EmptyState bare className="summary__no-records">
            {view.noRecords}
          </EmptyState>
        )}

        <div className="summary__group" ref={detailsRef} tabIndex={-1}>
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
        <PrimaryAction
          disabled={busy}
          onClick={() => {
            detailsRef.current?.focus({ preventScroll: true });
            detailsRef.current?.scrollIntoView({ block: 'start' });
          }}
        >
          Ver detalle
        </PrimaryAction>
        <TextButton onClick={onDone} disabled={busy} className="summary__done">
          Volver al inicio
        </TextButton>
      </div>
    </div>
  );
}
