import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlanDay } from '../../storage';
import { EditorialHome, editorialRoutines } from './EditorialHome';

const day = (id: string, name: string, order: number, hasItems = true): PlanDay => ({
  id, name, order, items: hasItems ? [{ id: id + '-item', exerciseNameSnapshot: 'Ejercicio de prueba' } as PlanDay['items'][number]] : [],
});
const mixed = [
  day('old-leg', 'PIERNA', 0),
  day('old-press', 'TORSO A', 1),
  day('old-deadlift', 'TORSO B', 2),
  day('old-prep', 'PREPARACIÓN FÚTBOL', 3),
  day('current-leg', 'SENTADILLA / PIERNA', 4),
  day('current-press', 'PRESS BANCA / EMPUJE', 5),
  day('current-deadlift', 'PESO MUERTO / TRACCIÓN', 6),
  day('current-prep', 'MOVILIDAD Y CORE', 7),
] as const;

describe('Inicio with a plan from two releases', () => {
  it('renders exactly four routine buttons without changing stored rows', () => {
    const markup = renderToStaticMarkup(<EditorialHome plan={mixed} suggested={null}
      openWorkout={null} busy={false} notice={null} lostData={false}
      onStart={() => {}} onRetry={() => {}} onResume={() => {}} />);
    expect(markup.match(/aria-label="Empezar [^"]+"/g)).toEqual([
      'aria-label="Empezar Press banca"',
      'aria-label="Empezar Sentadilla"',
      'aria-label="Empezar Peso muerto"',
      'aria-label="Empezar Movilidad, opcional"',
    ]);
    expect(editorialRoutines(mixed).map(({ day }) => day.id)).toEqual([
      'current-leg', 'current-press', 'current-deadlift', 'current-prep',
    ]);
    expect(mixed.map(({ id }) => id)).toHaveLength(8);
  });

  it('keeps the existing suggested day if it is one of the duplicates', () => {
    const rows = editorialRoutines(mixed, 'old-press');
    expect(rows.filter(({ role }) => role === 'upperA').map(({ day }) => day.id)).toEqual(['old-press']);
  });

  it('uses a non-empty legacy copy if the current version has no exercises', () => {
    const rows = editorialRoutines([mixed[1], day('current-press', 'PRESS BANCA / EMPUJE', 5, false)]);
    expect(rows.map(({ day }) => day.id)).toEqual(['old-press']);
  });

  it('keeps distinct custom routines and groups abbreviated built-in names', () => {
    const rows = editorialRoutines([...mixed, day('copied-press', 'Press banca', 8),
      day('warmup', 'Mi calentamiento', 9)]);
    expect(rows.filter(({ role }) => role === 'upperA')).toHaveLength(1);
    expect(rows.find(({ day }) => day.id === 'warmup')?.title).toBe('Mi calentamiento');
  });
});
