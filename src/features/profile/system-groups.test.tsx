/**
 * What Sistema stops saying — owner request, 2026-12-13.
 *
 * «Veo muchisimo texto en "perfil" que no sirve para absolutamente nada.» The owner
 * asked for the explanation to go and for the controls to stay. These tests pin that
 * line: the two groups keep the facts that are acted on — the mode, the app version and
 * the typed deletion of the whole store — and print none of the prose around them.
 *
 * Static markup, same discipline as `ProfileScreen.test.tsx`: no DOM, no interaction.
 */

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { StoragePort } from '../../storage';
import type { InstallState } from './device-mode';
import { InstallGroup } from './InstallGroup';
import { buildSubtitle } from './copy';
import { StorageGroup } from './StorageGroup';

const INSTALLED: InstallState = {
  mode: 'installed',
  word: 'Instalada',
  advisory: null,
  emphasiseExport: false,
};

const TABBED: InstallState = {
  mode: 'tab',
  word: 'En una pestaña de Safari',
  advisory: { title: 'Instálala', text: 'Compartir → Añadir a inicio' },
  emphasiseExport: true,
};

describe('the install card states the mode and the version, and nothing else', () => {
  it('prints no install instructions, no schema version and no permanence essay', () => {
    const markup = renderToStaticMarkup(<InstallGroup install={TABBED} />);

    expect(markup).toContain('Versión de la app');
    expect(markup).toContain('En una pestaña de Safari');
    expect(markup).not.toContain('Para instalarla');
    expect(markup).not.toContain('Formato de copia');
    expect(markup).not.toContain('Exporta antes');
  });

  it('says nothing about the seven-day limit once the app is installed', () => {
    const markup = renderToStaticMarkup(<InstallGroup install={INSTALLED} />);

    expect(markup).toContain('Instalada');
    expect(markup).not.toContain('siete días');
    expect(markup).not.toContain('copia duradera');
  });
});

describe('the storage group keeps the deletion and loses the figures', () => {
  it('offers the typed deletion without the eviction essay or the space lines', () => {
    const markup = renderToStaticMarkup(
      <StorageGroup storage={null as unknown as StoragePort} onChanged={() => undefined} />,
    );

    expect(markup).toContain('Borrar todos los datos');
    expect(markup).not.toContain('Safari puede borrar estos datos');
    expect(markup).not.toContain('Almacenamiento');
  });
});

/**
 * The build the phone is running (owner report, 2026-12-13).
 *
 * Five deploys went out and the only way to tell which one a device had was to compare
 * screenshots. The card now carries the commit the bundle was built from, so "updated" is a
 * fact and not a guess.
 */
describe('the install card names the build it runs', () => {
  it('prints the stamped commit next to the version', () => {
    expect(buildSubtitle('9319fd4')).toBe('Build 9319fd4');
  });

  it('says no stamp for a build nobody stamped, instead of inventing one', () => {
    expect(buildSubtitle('')).toBe('Compilación local');
  });
});
