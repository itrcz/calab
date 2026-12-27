import { create } from 'zustand';

/**
 * What the open folded island is to a web app's native view (drawn above the whole page):
 * - `panel` — opened by the person (hover, click, keyboard): it lies over the site, which keeps its
 *   place and size; a picture of the site takes the view's place meanwhile (AppScreen);
 * - `band` — opened by itself with a question («Начать запись встречи?») and held until answered:
 *   the site must stay live meanwhile, so the view gives up a band for it, like for a knock card;
 * - null — closed, its closing animation included.
 */
export type IslandOver = 'panel' | 'band' | null;

/**
 * The folded bottom island (ADR-0146), outside React so the island (features/shell/BottomIsland)
 * and the web app screen (features/webapps/AppScreen) meet without knowing each other. Written only
 * on open / close and when the app's view comes or goes; nothing ticks here.
 */
export const useIsland = create<{
  /** Asked to be open (IslandHover). */
  open: boolean;
  over: IslandOver;
  /** A question in the island waits for an answer (MeetingRecordPrompt). */
  prompt: boolean;
  /** A web app's native view is on screen: a panel drawn now would be cut by it. */
  viewUp: boolean;
}>()(() => ({ open: false, over: null, prompt: false, viewUp: false }));

/**
 * The island is drawn: open, and no native view hides a part of it. Opened over a web app, it waits
 * for the view to step aside instead of showing the strip left of the site first.
 */
export function islandDrawn(s: { open: boolean; over: IslandOver; viewUp: boolean }): boolean {
  return s.open && (s.over === 'band' || !s.viewUp);
}
