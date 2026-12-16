/**
 * The React seam over the machine: one machine per mount, one clock at the top, and a
 * `now` that ticks.
 *
 * The screen below this hook receives `now` as a parameter and never reads the clock
 * itself; the only interval in the session screen lives here. The tick exists for the
 * top bar's time — there is no countdown to drive, because the session has no rest
 * timer (S5) and nothing on it depends on the clock for state.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Exercise } from '../../core/domain';
import type { SessionEvent } from '../../core/session/model';
import type { StoragePort } from '../../storage';
import {
  createSessionMachine,
  screenStateOf,
  type Clock,
  type SessionJournal,
  type SessionMachine,
  type SessionRuntime,
  type ScreenState,
} from './controller';
import { createSessionStorageJournal } from './journal';

export interface UseSessionOptions {
  readonly sessionId?: string | undefined;
  readonly storage: StoragePort;
  readonly clock: Clock;
  readonly journal?: SessionJournal | undefined;
}

export interface SessionController {
  /** The machine itself, for the demo's primed events. Not used by the screen's UI. */
  readonly machine: SessionMachine;
  readonly runtime: SessionRuntime;
  readonly screenState: ScreenState;
  dispatch(event: SessionEvent): void;
  /** `Sugerir otro ejercicio`, applied to one exercise session of this session. */
  substitute(exerciseSessionId: string, candidate: Exercise): void;
  retry(): void;
  dismissRecovery(): void;
}

export function useSessionController(options: UseSessionOptions): SessionController {
  const { storage, clock, journal, sessionId } = options;

  // One machine per mount. The demo remounts the screen per scenario with a `key`, so
  // a new scenario never inherits the previous one's writes.
  const [machine] = useState(() =>
    createSessionMachine({ storage, clock, sessionId, journal: journal ?? createSessionStorageJournal() }),
  );

  const runtime = useSyncExternalStore(machine.subscribe, machine.runtime, machine.runtime);

  useEffect(() => {
    void machine.boot();
  }, [machine]);

  const dispatch = useCallback(
    (event: SessionEvent) => {
      void machine.dispatch(event, clock.now());
    },
    [machine, clock],
  );

  const retry = useCallback(() => {
    void machine.retry(clock.now());
  }, [machine, clock]);

  const substitute = useCallback(
    (exerciseSessionId: string, candidate: Exercise) => {
      void machine.substitute({ exerciseSessionId, candidate, now: clock.now() });
    },
    [machine, clock],
  );

  const dismissRecovery = useCallback(() => {
    machine.dismissRecovery();
  }, [machine]);

  const screenState = useMemo(() => screenStateOf(runtime), [runtime]);

  return { machine, runtime, screenState, dispatch, substitute, retry, dismissRecovery };
}
