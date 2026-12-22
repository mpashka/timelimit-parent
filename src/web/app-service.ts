/**
 * Whether a row of the app list says anything to the parent. Only the fields the choice needs: the list
 * types live in `api.ts`, which the tests do not compile — it speaks to the browser.
 */
export interface ServiceApp { service: boolean, weekMs: number, rule: unknown }

/** A service app with neither time this week nor a rule of its own says nothing to the parent. */
// @tag:app-service
export const quietService = (app: ServiceApp): boolean => app.service && app.weekMs === 0 && app.rule === null

/**
 * 🚨 Narrowed to one category, service apps stay visible: «Разложить ›» leads here for exactly those.
 * Hiding them answered the notice «Новое приложение — X» with an empty category (tim-551, 2026-12-22).
 */
// @tag:app-service
export const showsQuietService = ({ only, allService, searching }: { only: boolean, allService: boolean, searching: boolean }): boolean =>
  only || allService || searching
