/**
 * Instalación — the mode and the app version, and nothing else. design-system §2.5.
 *
 * The owner asked for the prose to go (2026-12-13): «Veo muchísimo texto en "perfil" que
 * no sirve para absolutamente nada.» The install instructions, the seven-day essay and
 * the backup schema row left with it. What stays is what he acts on — whether the app
 * runs installed or in a tab, and which build he is looking at, which is how an update is
 * told apart from a stale copy.
 *
 * The update prompt lives at the top of the screen as the platform banner of §7.8; this
 * card does not repeat it.
 */

import { Card, DataRow, SectionLabel } from '../../design-system';
import { APP_BUILD, APP_VERSION, buildSubtitle } from './copy';
import type { InstallState } from './device-mode';

export interface InstallGroupProps {
  readonly install: InstallState;
}

export function InstallGroup({ install }: InstallGroupProps): React.ReactElement {
  return (
    <section className="profile__section">
      <SectionLabel>App</SectionLabel>

      <Card padding="list">
        <DataRow
          title="Modo"
          subtitle={install.mode === 'installed' ? 'Pantalla de inicio' : 'Safari, con barra del navegador'}
          value={install.word}
        />
        <DataRow title="Versión de la app" value={APP_VERSION} subtitle={buildSubtitle(APP_BUILD)} />
      </Card>
    </section>
  );
}
