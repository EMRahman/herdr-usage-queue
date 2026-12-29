import { describe, expect, test } from "bun:test";
import { DIALOG_MAX_SHARE, DIALOG_WIDTH, dialogWidth, MAP, MAP_DIALOG, MAP_SHARE, mapDialogSize, mapGeometry } from "../herdr-app/mods/usage-queue/dialog.js";

describe("dialog sizing", () => {
  test("fixed-width dialogs use wider preferred widths on roomy windows", () => {
    const wide = { width: 1600, height: 1000 };
    expect(dialogWidth(DIALOG_WIDTH.job, wide, 1)).toBe(760);
    expect(dialogWidth(DIALOG_WIDTH.add, wide, 1)).toBe(740);
    expect(dialogWidth(DIALOG_WIDTH.settings, wide, 1)).toBe(680);
    expect(dialogWidth(DIALOG_WIDTH.job, null, 1)).toBe(760);
  });

  test("fixed-width dialogs clamp to the logical viewport on narrow or zoomed windows", () => {
    expect(dialogWidth(DIALOG_WIDTH.job, { width: 700, height: 800 }, 1)).toBe(Math.round(700 * DIALOG_MAX_SHARE));
    expect(dialogWidth(DIALOG_WIDTH.job, { width: 1000, height: 800 }, 1.5)).toBe(Math.round((1000 / 1.5) * DIALOG_MAX_SHARE));
    // Invalid zoom falls back to 1 rather than dividing by 0 or NaN.
    expect(dialogWidth(DIALOG_WIDTH.settings, { width: 1600, height: 900 }, 0)).toBe(680);
  });

  test("dependency map cards and minimum dialog width give room for titles and legend", () => {
    expect(MAP.w).toBeGreaterThanOrEqual(280);
    expect(MAP_DIALOG.minW).toBeGreaterThanOrEqual(720);
    const small = { cols: 1, rows: 1 };
    expect(mapDialogSize(small, { width: 1600, height: 1000 }, 1).w).toBe(MAP_DIALOG.minW);

    const wide = { cols: 4, rows: 2 };
    const geom = mapGeometry(wide);
    expect(geom.width).toBe(MAP.gutter + MAP.pad + 4 * MAP.w + 3 * MAP.colGap + MAP.pad);
    expect(mapDialogSize(wide, { width: 2000, height: 1000 }, 1).w).toBe(Math.round(geom.width + MAP_DIALOG.w));
    expect(mapDialogSize(wide, { width: 1000, height: 1000 }, 1).w).toBe(Math.round(1000 * MAP_SHARE));
  });
});
