import type { IllustrationKey } from './pictograms';

/** Transparent exercise artwork, by pictogram key and relative to the app base URL. */
export const RENDERED_ARTWORK: Partial<Record<IllustrationKey, string>> = {
  'bench-press': 'art/bench-press-editorial-v2.webp',
  'squat-back': 'art/squat-back-editorial-v2.webp',
  'deadlift-barbell': 'art/deadlift-barbell-editorial-v2.webp',
};

/** Variants without a matching illustration keep their own line drawing. */
export function renderedArtworkOf(illustration: IllustrationKey): string | null {
  return RENDERED_ARTWORK[illustration] ?? null;
}
