/**
 * The settings tab's declarative half (Obsidian 1.13+): the three toggles
 * it defines, and the value hooks Obsidian calls to read and write them.
 * Every write must go through `updateSettings()`, which saves data.json.
 */
import { afterEach, describe, expect, it } from "vitest";
import { apiVersion } from "obsidian";
import BetterGitPlugin, { BetterGitSettingTab } from "../src/main";
import { DEFAULT_SETTINGS } from "../src/settings";

interface ToggleDefinition {
  name: string;
  desc: string;
  control: {
    type: string;
    key: string;
    defaultValue: boolean;
    disabled?: () => boolean;
  };
}

function setup(): {
  plugin: BetterGitPlugin;
  tab: BetterGitSettingTab;
  saves: unknown[];
  definitions: () => ToggleDefinition[];
} {
  const plugin = new BetterGitPlugin({} as never, {} as never);
  const tab = new BetterGitSettingTab({} as never, plugin);
  const saves = (plugin as unknown as { saves: unknown[] }).saves;
  return {
    plugin,
    tab,
    saves,
    definitions: () =>
      tab.getSettingDefinitions() as unknown as ToggleDefinition[]
  };
}

function refreshes(tab: BetterGitSettingTab): number {
  return (tab as unknown as { domStateRefreshes: number }).domStateRefreshes;
}

describe("settings tab definitions", () => {
  it("defines the three switches as toggles, in order, with their defaults", () => {
    const { definitions } = setup();
    expect(
      definitions().map((d) => [d.control.type, d.control.key, d.control.defaultValue])
    ).toEqual([
      ["toggle", "backgroundFetch", DEFAULT_SETTINGS.backgroundFetch],
      ["toggle", "autoPull", DEFAULT_SETTINGS.autoPull],
      ["toggle", "autoPush", DEFAULT_SETTINGS.autoPush]
    ]);
    expect(definitions().map((d) => d.name)).toEqual([
      "Fetch in the background",
      "Pull automatically",
      "Push automatically"
    ]);
    for (const d of definitions()) expect(d.desc.length).toBeGreaterThan(0);
  });

  it("disables only auto-pull, and only while background fetch is off", async () => {
    const { tab, definitions } = setup();
    const [fetch, pull, push] = definitions();
    expect(fetch.control.disabled).toBeUndefined();
    expect(push.control.disabled).toBeUndefined();
    expect(pull.control.disabled?.()).toBe(false);
    await tab.setControlValue("backgroundFetch", false);
    // Evaluated on each render, so the same definition sees the change.
    expect(pull.control.disabled?.()).toBe(true);
  });
});

describe("settings tab value hooks", () => {
  it("reads the plugin's current settings", async () => {
    const { plugin, tab } = setup();
    expect(tab.getControlValue("autoPush")).toBe(false);
    await plugin.updateSettings({ autoPush: true });
    expect(tab.getControlValue("autoPush")).toBe(true);
    expect(tab.getControlValue("repoPath")).toBeUndefined();
  });

  it("writes through updateSettings, which saves data.json", async () => {
    const { plugin, tab, saves } = setup();
    await tab.setControlValue("autoPull", true);
    expect(plugin.settings.autoPull).toBe(true);
    expect(saves).toEqual([
      { backgroundFetch: true, autoPull: true, autoPush: false }
    ]);
  });

  it("ignores unknown keys and non-boolean values, saving nothing", async () => {
    const { plugin, tab, saves } = setup();
    await tab.setControlValue("repoPath", true);
    await tab.setControlValue("autoPush", "yes");
    expect(plugin.settings).toEqual(DEFAULT_SETTINGS);
    expect(saves).toEqual([]);
  });

  it("re-checks disabled rows only when background fetch changes", async () => {
    const { tab } = setup();
    await tab.setControlValue("autoPush", true);
    expect(refreshes(tab)).toBe(0);
    await tab.setControlValue("backgroundFetch", false);
    expect(refreshes(tab)).toBe(1);
  });

  describe("below Obsidian 1.13", () => {
    afterEach(() => {
      apiVersion.current = "1.16.0";
    });

    it("never calls refreshDomState, which does not exist there, but still saves", async () => {
      apiVersion.current = "1.12.7";
      const { plugin, tab } = setup();
      await tab.setControlValue("backgroundFetch", false);
      expect(refreshes(tab)).toBe(0);
      expect(plugin.settings.backgroundFetch).toBe(false);
    });
  });
});
