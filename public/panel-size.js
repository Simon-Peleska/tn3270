import { DYNAMIC_OVERSIZE, sizeMode } from "./settings.js";

export const sizeLayout = {
  title: "TN3270 Screen size",
  listTop: 4,

  /** @param {import('./panels.js').Panels} panel @param {import('./panels.js').PanelView} view */
  render(panel, view) {
    view.say(1, 1, "Status bar", "green");
    view.field(
      "statusBar",
      1,
      12,
      1,
      panel.deps.settings.values.statusBar ? "Y" : "N",
    );
    view.say(1, 14, "[Y/N]", "turquoise");
    view.say(2, 1, "S=Select (resets the Session)", "turquoise");
  },

  /** @param {import('./panels.js').Panels} panel @returns {import('./panels.js').Item[]} */
  items(panel) {
    const { settings } = panel.deps;
    const mode = sizeMode(settings.oversize);
    return [
      ...settings.modelChoices().map((model) => ({
        key: `model${model}`,
        label:
          settings.describeModel(model) + (model === 2 ? " (Default)" : ""),
        current: mode === "model" && model === settings.model,
        s: () => panel.applySize(model, ""),
      })),
      {
        key: "dynamic",
        label: "Dynamic - 62x160",
        current: mode === "dynamic",
        s: () => panel.applySize(settings.model, DYNAMIC_OVERSIZE),
      },
      {
        key: "fit",
        label: "Fit to window (based on font size 2.Font)",
        current: mode === "fit",
        s: () =>
          panel.applySize(settings.model, panel.fitOversize(settings.model)),
      },
    ];
  },

  /** @param {import('./panels.js').Panels} panel @param {Record<string, string>} values */
  input(panel, values) {
    const { settings } = panel.deps;
    if (values.statusBar === undefined) return;
    const answer = values.statusBar.trim().toUpperCase();
    if (answer !== "Y" && answer !== "N") {
      panel.message = panel.problem("E5049", "Status bar must be Y or N");
      return;
    }
    const shown = answer === "Y";
    if (shown === settings.values.statusBar) return;
    settings.values.statusBar = shown;
    settings.save();
    panel.deps.applyStatusBar(shown);
    // The row it took is the host's now, or the other way round.
    panel.refit();
  },
};
