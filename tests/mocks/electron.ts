/**
 * Stand-in for the `electron` module, which Obsidian supplies at runtime.
 * Tests never reach it: they override `GitView.electronShell()` per
 * instance (tests/row-actions.test.ts). It exists so that importing
 * src/view.ts resolves outside Electron.
 */
export const shell = {
  openPath: async (_path: string): Promise<string> =>
    "electron is not available in tests",
  trashItem: async (_path: string): Promise<void> => {
    throw new Error("electron is not available in tests");
  }
};
