/**
 * The part of the `electron` module the pane uses: two `shell` methods,
 * for rows Obsidian does not index (opening a file, and trashing one).
 * Declared here rather than pulled from @types/electron: `electron` is an
 * esbuild external supplied by the host at runtime, not a package
 * dependency.
 *
 * Note the asymmetry, which is the easy bug here — `openPath` RESOLVES
 * with a non-empty error string on failure (empty string is success),
 * while `trashItem` REJECTS. Both call sites handle their own shape.
 */
declare module "electron" {
  export interface Shell {
    openPath(path: string): Promise<string>;
    trashItem(path: string): Promise<void>;
  }
  /** Typed as possibly absent: a host without it gets a Notice, not a throw. */
  export const shell: Shell | undefined;
}
