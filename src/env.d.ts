/**
 * The bundle's own identity, injected by `vite.config.ts`.
 *
 * The owner cannot tell one deploy from another on the phone, and neither can the parent:
 * after five deploys the only way to know which code is running was to ask for a screenshot
 * and guess. `__BUILD__` is the commit the bundle was built from, or the empty string for a
 * build nobody stamped.
 */
declare const __BUILD__: string;
