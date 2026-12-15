/** Ajustes keeps infrequent controls behind named disclosures without changing stored data. */
import { Suspense, lazy, useCallback, useMemo, useRef, useState } from 'react';
import { Banner, Card, DataRow, ErrorBanner, Icon, TextButton } from '../../design-system';
import { EQUIPMENT_TYPES, type Equipment } from '../../core/domain';
import { OWNER_NAME } from '../../core/owner';
import type { UserProfile } from '../../storage';
import { useAppServices } from '../../app/providers';
import { useSync } from '../../cloud/useSync';
import { createProfileId } from './browser-edges';
import { ChipChoices, Note } from './fields';
import { dataState, evictionCopy } from './launch-marker';
import { installState } from './device-mode';
import { updateState } from './update-state';
// The account card is the only thing in the app that needs the Supabase client, and that
// client is most of a chunk on its own. Loading it with the screen would make every install
// pay 60 kB gzip for a feature most launches never open; splitting it means the shell stays
// where it was and the account code arrives when Perfil does.
const AccountGroup = lazy(async () => {
  const module = await import('./AccountGroup');
  return { default: module.AccountGroup };
});
import type { AccountSyncView } from './account-sync';
import { BackupGroup } from './BackupGroup';
import { InstallGroup } from './InstallGroup';
import { StorageGroup } from './StorageGroup';
import { useBackupExport } from './useBackupExport';
import { useProfileData, useUpdateWatch } from './useProfileData';
import {
  EQUIPMENT_WORD,
  MASS_UNITS,
  MASS_UNIT_WORD,
  WEIGHT_GOALS,
  WEIGHT_GOAL_WORD,
  defaultProfile,
} from './copy';
import './profile.css';

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function ProfileScreen(): React.ReactElement {
  const { storage, cloud, clock } = useAppServices();
  const { data, markerStore, reload } = useProfileData();
  const update = useUpdateWatch();
  const exportControl = useBackupExport({ storage, clock, markerStore });

  // One sync service per session, behind the card: signed out — or on a build with no
  // project — this stays `sin conexión` and does no work. It never makes a screen wait.
  // `historyAt` is the launch marker's instant, and it is what the history migration
  // stamps a configuration row with: such a row has never had an instant of its own.
  const now = useCallback(() => clock.now(), [clock]);
  const historyAt = data.marker?.firstLaunchAt ?? null;
  const sync = useSync({ storage: cloud.storage, subscribeWrites: cloud.written, now, historyAt });
  const accountSync = useMemo<AccountSyncView>(
    () => ({
      phase: sync.phase,
      pendingCount: sync.pending,
      lastSyncedAt: sync.lastSyncedAt,
      migrated: sync.migrated,
      reason: sync.reason,
      failure: sync.failure,
      onSync: sync.syncNow,
      onRetry: sync.syncNow,
    }),
    [sync.phase, sync.pending, sync.lastSyncedAt, sync.migrated, sync.reason, sync.failure, sync.syncNow],
  );

  const [saveFailed, setSaveFailed] = useState(false);
  const profileRef = useRef<UserProfile | null>(null);
  const draftId = useRef<string | null>(null);
  const lastPatch = useRef<Partial<UserProfile>>({});
  const importAnchor = useRef<HTMLDivElement | null>(null);
  const backups = useRef<HTMLDetailsElement | null>(null);

  profileRef.current = data.profile;

  const writeProfile = useCallback(
    (patch: Partial<UserProfile>): void => {
      lastPatch.current = patch;
      draftId.current ??= createProfileId(clock.now());
      const base = profileRef.current ?? defaultProfile(draftId.current);
      void (async () => {
        try {
          await storage.profile.save({ ...base, ...patch });
          setSaveFailed(false);
          await reload();
        } catch {
          setSaveFailed(true);
        }
      })();
    },
    [clock, reload, storage],
  );

  const installed = installState(data.installed);
  const updateView = updateState({
    waiting: update.runtime.waiting,
    sessionRunning: data.sessionRunning,
    applying: update.applying,
  });
  const state = data.marker === null ? 'first-run' : dataState(data.marker, data.snapshot);
  const ready = data.phase === 'ready';

  const goToImport = (): void => {
    const anchor = importAnchor.current;
    if (anchor === null) return;
    // The import form is intentionally tucked behind a native disclosure so export stays
    // visible and the most-used profile controls keep first place. An eviction banner is
    // a direct request to restore: open the disclosure before moving focus into it.
    if (backups.current !== null) backups.current.open = true;
    anchor.closest('details')?.setAttribute('open', '');
    anchor.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start',
    });
    anchor.focus();
  };

  return (
    <div className="profile">
      <h1 className="ds-screen-title">Ajustes</h1>

      {/* §7.8: the evicted state is the only platform state that is not dismissible. */}
      {state === 'evicted' && data.marker !== null ? (
        <Banner
          tone="danger"
          title={evictionCopy(data.marker)}
          action={{ label: 'Importar copia', onClick: goToImport }}
        />
      ) : null}

      {updateView.phase === 'idle' ? null : (
        <Banner
          tone="warning"
          title={updateView.title ?? 'Hay una versión nueva.'}
          {...(updateView.text === null ? {} : { text: updateView.text })}
          {...(updateView.actionLabel === null
            ? {}
            : {
                action: {
                  label: updateView.actionLabel,
                  onClick: update.applyUpdate,
                  disabled: !updateView.actionEnabled,
                },
              })}
        />
      )}

      {data.phase === 'failed' && data.error !== null ? (
        <ErrorBanner message={data.error} onRetry={() => void reload()} />
      ) : null}

      {data.phase === 'loading' ? <p className="ds-meta">Leyendo tus datos…</p> : null}

      {ready ? (
        <>
          <ProfileSection
            profile={data.profile}
            saveFailed={saveFailed}
            onWrite={writeProfile}
            onRetry={() => writeProfile(lastPatch.current)}
          />

          <SettingsGroup title="Cuenta y sincronización">
            <Suspense fallback={null}>
              <AccountGroup sync={accountSync} showLabel={false} />
            </Suspense>
          </SettingsGroup>

          <SettingsGroup title="Rutinas y calendario">
            <Card padding="list">
              <DataRow
                title="Gestionar rutinas y ejercicios"
                onSelect={() => { window.location.hash = '#/entrenar'; }}
              />
              <DataRow
                title="Plan semanal y fútbol"
                onSelect={() => { window.location.hash = '#/inicio/agenda'; }}
              />
            </Card>
            {data.profile === null ? null : (
              <TrainingSection profile={data.profile} onWrite={writeProfile} />
            )}
          </SettingsGroup>

          <SettingsGroup title="Copia de seguridad" detailsRef={backups}>
            {installed.advisory === null ? null : (
              <Banner
                tone="warning"
                title={installed.advisory.title}
                action={{ label: 'Exportar copia', onClick: () => exportControl.start() }}
              />
            )}
            <BackupGroup
              storage={storage}
              exportControl={exportControl}
              onChanged={() => void reload()}
              importAnchor={importAnchor}
              showLabel={false}
            />
          </SettingsGroup>

          <SettingsGroup title="Almacenamiento y versión">
            <StorageGroup storage={storage} onChanged={() => void reload()} />
            <InstallGroup install={installed} />
            {update.runtime.detail === null ? null : (
              <Note>No se pudo comprobar el funcionamiento sin conexión.</Note>
            )}
          </SettingsGroup>
        </>
      ) : null}
    </div>
  );
}

interface SettingsGroupProps {
  readonly title: string;
  readonly children: React.ReactNode;
  readonly detailsRef?: React.RefObject<HTMLDetailsElement | null>;
}

export function SettingsGroup({ title, children, detailsRef }: SettingsGroupProps): React.ReactElement {
  return (
    <details className="profile__group" ref={detailsRef}>
      <summary className="profile__group-trigger">
        <span>{title}</span>
        <Icon name="chevronDown" size={18} />
      </summary>
      <div className="profile__group-body">{children}</div>
    </details>
  );
}

interface ProfileSectionProps {
  readonly profile: UserProfile | null;
  readonly saveFailed: boolean;
  readonly onWrite: (patch: Partial<UserProfile>) => void;
  readonly onRetry: () => void;
}

/** Nombre y la línea que resume el perfil: the identity card of the screen and the lead of
 *  its first group, one tonal step above the canvas (T9). The mark is the approved asset,
 *  not a photo; the summary under the name is derived from `UserProfile` (`goalsLine`) so
 *  no decorative sentence has to be invented.
 *
 *  El nombre es el de la app, no el del perfil (spec S4): `OWNER_NAME` sale de
 *  `src/core/owner.ts` y se imprime siempre, con una línea que dice lo único que hay que
 *  saber de él —que no se cambia—. El campo que había aquí desapareció con la regla que lo
 *  justificaba (el nombre derivado de la cuenta, ya retirado), así que la tarjeta no tiene
 *  nada en lo que escribir. `profile.displayName` se queda en el modelo, en la copia y en
 *  la nube sin que nadie lo reescriba. */
export function ProfileSection({
  profile,
  saveFailed,
  onWrite,
  onRetry,
}: ProfileSectionProps): React.ReactElement {
  return (
    <section className="profile__section">
      <Card className="profile__identity-card">
        <div className="profile__identity">
          <span className="profile__monogram" aria-hidden="true">
            <img
              className="profile__mark"
              src={`${import.meta.env.BASE_URL}logo-mark.svg`}
              alt=""
              width={44}
              height={44}
            />
          </span>

          <div className="profile__identity-text">
            {profile === null ? (
              <>
                <p className="ds-body">
                  Aún no tienes perfil.
                </p>
                <TextButton align="start" onClick={() => onWrite({})}>
                  Crear perfil
                </TextButton>
              </>
            ) : (
              <>
                <p className="ds-card-title ds-card-title--large">{OWNER_NAME}</p>
              </>
            )}
          </div>
        </div>
      </Card>

      {saveFailed ? (
        <ErrorBanner message="No se pudo guardar el perfil. Inténtalo otra vez." onRetry={onRetry} />
      ) : null}
    </section>
  );
}

interface TrainingSectionProps {
  readonly profile: UserProfile;
  readonly onWrite: (patch: Partial<UserProfile>) => void;
}

/**
 * Training settings, one compact labelled row each. Goal and units sit here because both
 * change how a training number is read, and neither deserves a section of its own.
 *
 * There is no `Descanso automático` switch: the session has no rest timer (S5).
 * `UserProfile.autoStartRestTimer` stays in the stored model — removing a field needs a
 * migration — but nothing reads it, so offering the switch would be a lie.
 */
function TrainingSection({
  profile,
  onWrite,
}: TrainingSectionProps): React.ReactElement {
  return (
    <Card padding="list" className="profile__settings">
      {/* No «días por semana» control: the week is the programme's, not a preference the
          owner tunes on a screen. The stored field stays for old backups and for the
          gate's session count; nothing here edits it (odd/tasks/account-first.md). */}
      <div className="profile__setting">
        <span className="profile__setting-label">Equipo disponible</span>
        <ChipChoices
          label="Equipo disponible"
          choices={EQUIPMENT_TYPES.map((equipment) => ({
            value: equipment,
            word: EQUIPMENT_WORD[equipment],
          }))}
          selected={profile.availableEquipment}
          onToggle={(equipment) => onWrite({ availableEquipment: toggle(profile, equipment) })}
        />
      </div>

      <div className="profile__setting">
        <span className="profile__setting-label">Objetivo de peso</span>
        <ChipChoices
          label="Objetivo de peso"
          choices={WEIGHT_GOALS.map((goal) => ({ value: goal, word: WEIGHT_GOAL_WORD[goal] }))}
          selected={profile.weightGoal === null ? [] : [profile.weightGoal]}
          onToggle={(goal) => onWrite({ weightGoal: profile.weightGoal === goal ? null : goal })}
        />
      </div>

      <div className="profile__setting">
        <span className="profile__setting-label">Unidades</span>
        <ChipChoices
          label="Unidades"
          choices={MASS_UNITS.map((unit) => ({ value: unit, word: MASS_UNIT_WORD[unit] }))}
          selected={[profile.massUnit]}
          onToggle={(unit) => onWrite({ massUnit: unit })}
        />
      </div>

    </Card>
  );
}

/** Toggling equipment: the list is the owner's, and an empty list is explained above. */
function toggle(profile: UserProfile, equipment: Equipment): readonly Equipment[] {
  return profile.availableEquipment.includes(equipment)
    ? profile.availableEquipment.filter((entry) => entry !== equipment)
    : [...profile.availableEquipment, equipment];
}
