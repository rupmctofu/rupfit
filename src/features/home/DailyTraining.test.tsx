import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { seedPlanDays } from '../../core/seed';
import type { WorkoutSession } from '../../storage';
import { DailyTrainingView, dailyRoutines } from './DailyTraining';

const days = seedPlanDays();
const complete = (planDayId: string): WorkoutSession => ({
  id: 'logged', planDayId, dayNameSnapshot: 'Rutina guardada', scheduledDate: 100,
  startedAt: 100, endedAt: 200, phase: { kind: 'normal' }, status: 'completed', exercises: [],
});

describe('daily training', () => {
  it('only shows the four routines and reuses a stored edit without exposing extra days', () => {
    const [leg, ...other] = days;
    if (leg === undefined) throw new Error('Missing seed');
    const custom = { ...leg, name: 'Mi entrenamiento de pierna', items: leg.items.slice(1) };
    const plan = [...other, custom, { ...leg, id: 'custom-extra', name: 'Full body' }];
    const { routines, recommended } = dailyRoutines(plan, []);
    expect(routines.map((item) => item.title)).toEqual(['Pierna', 'Empuje', 'Tracción', 'Movilidad + core']);
    expect(routines[0]?.day).toBe(custom);
    expect(recommended).toBe(leg.id);
  });

  it('advances between strength sessions without counting the optional routine', () => {
    expect(dailyRoutines(days, [complete('seed-day-fisico'), complete('seed-day-leg')]).recommended)
      .toBe('seed-day-torso-b');
    expect(dailyRoutines(days, [complete('seed-day-torso-b')]).recommended)
      .toBe('seed-day-torso-a');
  });

  it('offers only resume while a workout is in progress', () => {
    const active: WorkoutSession = { ...complete('seed-day-torso-a'), status: 'inProgress', endedAt: null };
    const output = renderToStaticMarkup(<DailyTrainingView
      data={{ plan: days, recent: [], active }}
      start={{ busy: false, notice: null, start: vi.fn(), retry: vi.fn(), dismiss: vi.fn() }}
      resume={vi.fn()}
    />);
    expect(output).toContain('Continuar entreno');
    expect(output).not.toContain('daily-routine');
  });
});
