/**
 * The plugin's settings: the three switches that let it talk to the
 * remote without a click. Pure — `main.ts` owns loading and saving.
 *
 * Everything else the pane shows still comes from git on each refresh;
 * these only decide WHEN the plugin fetches, pulls and pushes by itself.
 */
export interface BetterGitSettings {
  /**
   * `git fetch` while the pane is open, so the behind count is current.
   * Changes no file in the working tree.
   */
  backgroundFetch: boolean;
  /**
   * After a background fetch, fast-forward when the branch is only
   * behind. Acts only while `backgroundFetch` is on — without a fetch
   * there is nothing new to pull.
   */
  autoPull: boolean;
  /**
   * Push when the branch is only ahead: after each background fetch
   * (needs `backgroundFetch`), and right after each commit made in the pane.
   */
  autoPush: boolean;
}

/**
 * Fetching is on by default because it changes nothing the user can
 * lose; the two that move commits are opt-in.
 */
export const DEFAULT_SETTINGS: BetterGitSettings = {
  backgroundFetch: true,
  autoPull: false,
  autoPush: false
};

/**
 * Read whatever `data.json` holds. Only a real boolean under a known key
 * is honoured; anything else — no file, a hand-edited value, the
 * `repoPath` key an old install may have left behind — falls back to the
 * default for that key and is otherwise ignored.
 */
export function parseSettings(raw: unknown): BetterGitSettings {
  const bag =
    raw !== null && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : {};
  const flag = (key: keyof BetterGitSettings): boolean => {
    const value = bag[key];
    return typeof value === "boolean" ? value : DEFAULT_SETTINGS[key];
  };
  return {
    backgroundFetch: flag("backgroundFetch"),
    autoPull: flag("autoPull"),
    autoPush: flag("autoPush")
  };
}
