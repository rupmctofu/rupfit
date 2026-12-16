import { useState } from 'react';
import { Icon } from '../../design-system';
import type { Effort } from '../../core/domain';
import type { ExerciseState } from '../../core/session/model';
import { formatEffort, formatWeight, parseWeight } from './format';
import './editorial-session.css';

function parsedReps(raw: string): number | null {
  return /^\d{1,2}$/.test(raw) ? Number(raw) : null;
}

function NumberControl({ label, unit, value, onChange, onStep, inputMode, disabled, canLower }: {
  readonly label: string;
  readonly unit: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onStep: (direction: 1 | -1) => void;
  readonly inputMode: 'numeric' | 'decimal';
  readonly disabled: boolean;
  readonly canLower: boolean;
}): React.ReactElement {
  return (
    <div className="workout-number">
      <label className="workout-number__label">
        <span className="ds-visually-hidden">{label}</span>
        <input aria-label={label} type="text" inputMode={inputMode} value={value}
          placeholder="-" maxLength={inputMode === 'decimal' ? 8 : 2}
          onChange={(event) => onChange(event.currentTarget.value)}
          onFocus={(event) => event.currentTarget.select()}
          disabled={disabled} />
        <span aria-hidden="true">{unit}</span>
      </label>
      <span className="workout-number__steps">
        <button type="button" aria-label={'Subir ' + label.toLowerCase()} disabled={disabled} onClick={() => onStep(1)}>
          <span className="workout-number__up"><Icon name="chevronDown" size={16} /></span>
        </button>
        <button type="button" aria-label={'Bajar ' + label.toLowerCase()} disabled={disabled || !canLower}
          onClick={() => onStep(-1)}><Icon name="chevronDown" size={16} /></button>
      </span>
    </div>
  );
}

export function SetProgress({ exercise, slot, onEdit }: {
  readonly exercise: ExerciseState;
  readonly slot: number | null;
  readonly onEdit: (slot: number) => void;
}): React.ReactElement {
  return (
    <ol className="workout-steps" aria-label="Series del ejercicio">
      {Array.from({ length: exercise.prescription.sets }, (_, index) => {
        const number = index + 1;
        const entry = exercise.sets.find((candidate) => candidate.slot === number);
        const done = entry?.status === 'confirmed';
        return (
          <li key={number} className="workout-steps__item"
            aria-current={number === slot ? 'step' : undefined}>
            {done ? <button type="button" className="workout-steps__dot" aria-label={'Editar serie ' + number}
              onClick={() => onEdit(number)}><Icon name="check" size={19} /></button>
              : <span className="workout-steps__dot" aria-label={'Serie ' + number + (entry === undefined ? '' : ' omitida')}>
                {entry === undefined ? number : '-'}
              </span>}
          </li>
        );
      })}
    </ol>
  );
}

/** One form submission registers exactly the numbers shown. No separate weight-confirmation screen. */
export function ActiveSetEntry({
  exercise, slot, initialWeight, initialReps, increment, previous, busy,
  onWeightDraft, onRepsDraft, onRecord, onEdit, toolbar,
}: {
  readonly exercise: ExerciseState;
  readonly slot: number;
  readonly initialWeight: number | null;
  readonly initialReps: number;
  readonly increment: number;
  readonly previous: { weightKg: number; reps: number; effort?: Effort | null } | null;
  readonly busy: boolean;
  readonly onWeightDraft: (weight: number) => void;
  readonly onRepsDraft: (reps: number) => void;
  readonly onRecord: (weight: number, reps: number) => void;
  readonly onEdit: (slot: number) => void;
  readonly toolbar?: React.ReactNode;
}): React.ReactElement {
  const [kgText, setKgText] = useState(initialWeight === null ? '' : formatWeight(initialWeight));
  const [repText, setRepText] = useState(String(initialReps));
  const weight = parseWeight(kgText);
  const reps = parsedReps(repText);
  const timed = exercise.prescription.durationSeconds;
  const bodyOnly = increment === 0;
  const effectiveWeight = bodyOnly ? 0 : weight;
  const effectiveReps = timed === undefined ? reps : initialReps;

  const weightChanged = (value: string): void => {
    if (!/^\d{0,4}(?:[.,]\d{0,2})?$/.test(value)) return;
    setKgText(value);
    const parsed = parseWeight(value);
    if (parsed !== null) onWeightDraft(parsed);
  };
  const repsChanged = (value: string): void => {
    if (!/^\d{0,2}$/.test(value)) return;
    setRepText(value);
    const parsed = parsedReps(value);
    if (parsed !== null) onRepsDraft(parsed);
  };

  return (
    <form className="workout-set" onSubmit={(event) => {
      event.preventDefault();
      if (!busy && effectiveWeight !== null && effectiveReps !== null) {
        onRecord(effectiveWeight, effectiveReps);
      }
    }}>
      <div className="workout-set__control">
        <h2 className="workout-set__heading">Serie {slot} de {exercise.prescription.sets}</h2>
        <div className="workout-set__numbers">
          {!bodyOnly ? <NumberControl label="Peso" unit="kg" value={kgText} inputMode="decimal" disabled={busy}
            onChange={weightChanged} onStep={(direction) =>
              weightChanged(formatWeight(Math.min(9999, Math.max(0, (weight ?? 0) + direction * increment))))}
            canLower={(weight ?? 0) > 0} />
            : <div className="workout-number workout-number--plain">Peso corporal</div>}
          {timed === undefined ? <NumberControl label="Repeticiones" unit="repes" value={repText} inputMode="numeric"
            disabled={busy} onChange={repsChanged} onStep={(direction) =>
              repsChanged(String(Math.min(99, Math.max(0, (reps ?? 0) + direction))))}
            canLower={(reps ?? 0) > 0} />
            : <div className="workout-number workout-number--plain"><strong>{timed} s</strong> Objetivo</div>}
        </div>
        {previous === null ? null : <p className="workout-set__previous">
          Anterior: {formatWeight(previous.weightKg)} kg &times; {previous.reps}{
            previous.effort == null ? '' : ` · ${formatEffort(previous.effort)}`
          }
        </p>}
        {effectiveWeight === null ? <p className="workout-set__previous">Indica el peso para registrar la serie.</p> : null}
        <SetProgress exercise={exercise} slot={slot} onEdit={onEdit} />
        {toolbar}
      </div>
      <div className="workout-dock">
        <button className="workout-primary" type="submit"
          disabled={busy || effectiveWeight === null || effectiveReps === null}>
          {busy ? 'Guardando...' : 'Completar serie'}
          <span className="workout-primary__icon"><Icon name="chevronRight" size={24} /></span>
        </button>
      </div>
    </form>
  );
}
