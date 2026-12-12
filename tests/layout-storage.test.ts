/**
 * The pane's layout (rail widths, list open) persists through Obsidian's
 * per-vault local storage, `App#loadLocalStorage` / `saveLocalStorage`.
 * Storage failing must never surface: a read gives null (the defaults),
 * a write keeps the in-memory value.
 */
import { describe, expect, it } from "vitest";
import { GitView } from "../src/view";

interface StorageHooks {
  readStored(key: string): string | null;
  writeStored(key: string, value: string): void;
}

function viewWith(app: unknown): StorageHooks {
  const view = Object.create(GitView.prototype) as GitView;
  (view as unknown as Record<string, unknown>).app = app;
  return view as unknown as StorageHooks;
}

describe("layout storage", () => {
  it("round-trips a value through the app's local storage", () => {
    const store = new Map<string, unknown>();
    const view = viewWith({
      loadLocalStorage: (key: string) => store.get(key) ?? null,
      saveLocalStorage: (key: string, value: unknown) => store.set(key, value)
    });
    expect(view.readStored("dgit-sidebar-width")).toBeNull();
    view.writeStored("dgit-sidebar-width", "320");
    expect(store.get("dgit-sidebar-width")).toBe("320");
    expect(view.readStored("dgit-sidebar-width")).toBe("320");
  });

  it("reads anything but a string as nothing stored", () => {
    const view = viewWith({ loadLocalStorage: () => 320 });
    expect(view.readStored("dgit-sidebar-width")).toBeNull();
  });

  it("swallows storage failures in both directions", () => {
    const view = viewWith({
      loadLocalStorage: () => {
        throw new Error("storage disabled");
      },
      saveLocalStorage: () => {
        throw new Error("quota");
      }
    });
    expect(view.readStored("dgit-list-open")).toBeNull();
    expect(() => view.writeStored("dgit-list-open", "1")).not.toThrow();
  });
});
