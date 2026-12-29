// Sizing for Usage Queue's popup dialogs: wide enough that rows, chips and buttons fit without
// getting clipped, while clamping to the viewport on narrow or zoomed windows.
// Pure: no Herdr imports, so `bun test` runs it.

/** Preferred width (px) for each fixed-width dialog. */
export const DIALOG_WIDTH = {
  job: 760,
  add: 740,
  settings: 680,
};

/** Most of the window's logical width a fixed-width dialog may take. */
export const DIALOG_MAX_SHARE = 0.92;

/** Dependency map card size and spacing (px). */
export const MAP = { w: 280, h: 48, colGap: 20, rowGap: 36, pad: 16, gutter: 104 };

/** Room the map dialog needs around the map itself: padding, title, two lines of hint, the map
 *  area's top strip (legend, or the Remove dependency box), border, footer. */
export const MAP_DIALOG = { w: 36 + 2 + 12, h: 36 + 20 + 36 + 12 + 46 + 2 + 42 + 12, minW: 720, minH: 280 };

/** The most of the window the map dialog takes, each way: nearly all of it, with a margin so
 *  it still reads as a dialog. */
export const MAP_SHARE = 0.96;

/** Clamps a dialog's preferred width to the window's logical width (viewport / zoom), if known. */
export function dialogWidth(preferred, viewport = null, zoom = 1) {
  let w = preferred;
  const z = Number(zoom) > 0 ? Number(zoom) : 1;
  if (viewport?.width > 0) w = Math.min(w, (viewport.width / z) * DIALOG_MAX_SHARE);
  return Math.round(w);
}

/** Where the map's rows and columns go, and its size. Rows count up from the bottom: finished
 *  jobs low, jobs furthest from running on top. */
export function mapGeometry(map) {
  const x = (col) => MAP.gutter + MAP.pad + col * (MAP.w + MAP.colGap);
  const y = (row) => MAP.pad + (map.rows - 1 - row) * (MAP.h + MAP.rowGap);
  return { x, y, width: x(map.cols) - MAP.colGap + MAP.pad, height: y(-1) - MAP.rowGap + MAP.pad };
}

/** The map dialog's size for a map (px, whole): as big as the map needs, at least MAP_DIALOG's
 *  minimum, up to MAP_SHARE of the window each way. A bigger map scrolls (see renderMap). */
export function mapDialogSize(map, viewport = null, zoom = 1) {
  const { width, height } = mapGeometry(map);
  let w = Math.max(MAP_DIALOG.minW, width + MAP_DIALOG.w);
  let h = Math.max(MAP_DIALOG.minH, height + MAP_DIALOG.h);
  const z = Number(zoom) > 0 ? Number(zoom) : 1;
  if (viewport?.width > 0 && viewport?.height > 0) {
    w = Math.min(w, (viewport.width / z) * MAP_SHARE);
    h = Math.min(h, (viewport.height / z) * MAP_SHARE);
  }
  return { w: Math.round(w), h: Math.round(h) };
}
