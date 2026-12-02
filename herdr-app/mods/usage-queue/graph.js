// The dependency map: every job on a grid, finished ones at the bottom, then working ones, then
// waiting ones, furthest from running at the top. Each job sits above the job it waits for.
// Pure: jobs and state in, positions and edges out.

import { canWaitFor, classify, isFinished, waitFor } from "./queue.js";

/** Where a job is: "working" (launched, not finished), "waiting" (not launched) or "done"
 *  (launched and finished: merged, its agent done, or marked finished). */
export function stageOf(job, launchedIds, state) {
  if (!launchedIds.has(job.id)) return "waiting";
  return isFinished(state.jobs?.[job.id]) ? "done" : "working";
}

/** The bands, bottom to top. */
export const STAGES = ["done", "working", "waiting"];
const STAGE_RANK = { working: 0, waiting: 1, done: 2 };

/**
 * The map's layout. A job waits for at most one other, so the jobs form trees.
 *
 * Rows (counted from the bottom): one band per stage, done, then working, then waiting. Within a
 * band a job goes one row up for each job of its own stage that it waits for, directly or further
 * down the chain, so a waiting job that waits for another waiting job runs later and sits higher.
 * Two jobs in one chain never share a row.
 *
 * Columns: a tree per column group, a job in its first child's column, so a chain is one straight
 * line. Trees with something working come first, then ones with something waiting, then finished
 * ones. A job whose job is gone is a root; a loop (only from hand-edited files) is cut.
 *
 * Returns { nodes: [{ job, stage, col, row }], edges: [{ from, to, met }], counts, cols, rows,
 * bands: [{ stage, from, to }] } with `bands` holding each non-empty band's rows (from ≤ row ≤ to)
 * and `met` when the job waited for is finished.
 */
export function dependencyMap(jobs, state) {
  const { queued, launched } = classify(jobs, state);
  const launchedIds = new Set(launched.map((j) => j.id));
  const order = [...launched, ...queued];
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const stage = new Map(jobs.map((j) => [j.id, stageOf(j, launchedIds, state)]));
  const parent = new Map();
  for (const job of jobs) {
    const after = waitFor(job, state);
    if (after && after !== job.id && byId.has(after)) parent.set(job.id, after);
  }
  // Cut loops: walking up from any job must end. The first job found to close a loop loses its edge.
  for (const job of order) {
    const seen = new Set([job.id]);
    for (let id = job.id; parent.has(id);) {
      const up = parent.get(id);
      if (seen.has(up)) { parent.delete(id); break; }
      seen.add(up);
      id = up;
    }
  }
  const children = new Map();
  for (const job of order) {
    const p = parent.get(job.id);
    if (p) children.set(p, [...(children.get(p) ?? []), job]);
  }

  // The most urgent stage in a job's tree, for ordering: anything working puts it first.
  const best = new Map();
  const bestOf = (job) => {
    if (!best.has(job.id)) {
      let rank = STAGE_RANK[stage.get(job.id)];
      for (const c of children.get(job.id) ?? []) rank = Math.min(rank, bestOf(c));
      best.set(job.id, rank);
    }
    return best.get(job.id);
  };
  const sorted = (list) => [...list].sort((a, b) => bestOf(a) - bestOf(b) || order.indexOf(a) - order.indexOf(b));

  // How far up its band a job sits: the jobs of its own stage it waits for.
  const level = (job) => {
    let n = 0;
    for (let id = parent.get(job.id); id; id = parent.get(id)) if (stage.get(id) === stage.get(job.id)) n++;
    return n;
  };

  const nodes = [], edges = [];
  let next = 0;
  const place = (job) => {
    const kids = sorted(children.get(job.id) ?? []);
    // The first child takes this column (`next` hasn't moved), so a chain stays on one line.
    const node = { job, stage: stage.get(job.id), col: next, level: level(job) };
    nodes.push(node);
    if (!kids.length) next++;
    for (const c of kids) {
      place(c);
      edges.push({ from: job.id, to: c.id, met: isFinished(state.jobs?.[job.id]) });
    }
  };
  for (const job of sorted(order.filter((j) => !parent.has(j.id)))) place(job);

  const bands = [];
  let base = 0;
  for (const s of STAGES) {
    const own = nodes.filter((n) => n.stage === s);
    if (!own.length) continue;
    const height = Math.max(...own.map((n) => n.level)) + 1;
    for (const n of own) n.row = base + n.level;
    bands.push({ stage: s, from: base, to: base + height - 1 });
    base += height;
  }
  for (const n of nodes) delete n.level;

  const counts = { working: 0, waiting: 0, done: 0 };
  for (const n of nodes) counts[n.stage]++;
  return { nodes, edges, counts, cols: next, rows: base, bands };
}

/**
 * What dropping a job dragged on the map does. Dropped on another job, it waits for that one; on
 * the Remove dependency box (targetId null), for nothing. Only a waiting job moves: once launched, what it
 * waited for no longer matters.
 *
 * Dropped on a job that already waits for it (directly or further down), it moves past that job
 * in the chain instead of making a loop: it waits for the job it was dropped on, and the job that
 * waited for it directly takes over what it waited for. A waits for B, B dropped on A: B waits
 * for A, and A for what B waited for.
 *
 * Returns { after } (null: waits for nothing) plus, for a move past, { moved: { job, after } }
 * (the other job whose wait changes); { refused: why } when the drop isn't allowed; or null when
 * it changes nothing (dropped on itself, or on what it already waits for).
 */
export function mapDrop(job, targetId, jobs, state) {
  if (targetId === job.id) return null;
  const launched = new Set(classify(jobs, state).launched.map((j) => j.id));
  if (launched.has(job.id)) return { refused: `${job.title} has launched: what it waits for can't change now.` };
  const current = waitFor(job, state) ?? null;
  if (!targetId) return current ? { after: null } : null;
  if (targetId === current) return null;
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const target = byId.get(targetId);
  if (!target) return { refused: "That job is gone." };
  if (canWaitFor(job, jobs, state).some((j) => j.id === targetId)) return { after: targetId };
  if (isFinished(state.jobs?.[targetId])) return { refused: `${target.title} is finished: there's nothing to wait for.` };

  // The target waits for this job: walk down from it to the job that waits for this one directly.
  let next = target;
  for (const seen = new Set(); next && !seen.has(next.id) && waitFor(next, state) !== job.id;) {
    seen.add(next.id);
    next = byId.get(waitFor(next, state));
  }
  if (!next || waitFor(next, state) !== job.id) return { refused: `${target.title} waits for ${job.title}: that would be a loop.` };
  if (launched.has(next.id)) return { refused: `${next.title} has launched: what it waits for can't change now.` };
  // Handed on unless it no longer holds anything up (finished, or deleted). An id with no job
  // file yet still blocks (see blockedBy), so it's kept.
  const handOn = current && !isFinished(state.jobs?.[current]) && !state.deleted?.[current] ? current : null;
  return { after: targetId, moved: { job: next, after: handOn } };
}

/**
 * Card size, spacing and text for the map, px, roomiest first. The map uses the roomiest that
 * fits the room it has, so a bigger queue shows more jobs at once before it has to scroll.
 * `w`/`h` a card, `colGap`/`rowGap` between cards, `pad` around the map, `gutter` the band names'
 * column, `title`/`status` a card's two lines of text.
 */
export const MAP_DENSITIES = [
  { name: "roomy", w: 210, h: 48, colGap: 20, rowGap: 36, pad: 16, gutter: 104, title: 12.5, status: 11 },
  { name: "compact", w: 172, h: 42, colGap: 14, rowGap: 28, pad: 12, gutter: 88, title: 12, status: 10.5 },
  { name: "dense", w: 140, h: 36, colGap: 10, rowGap: 22, pad: 10, gutter: 72, title: 11.5, status: 10 },
];

/** Where a map's rows and columns go at a density, and its size. Rows count up from the bottom:
 *  finished jobs low, jobs furthest from running on top. */
export function mapGeometry(map, d = MAP_DENSITIES[0]) {
  const x = (col) => d.gutter + d.pad + col * (d.w + d.colGap);
  const y = (row) => d.pad + (map.rows - 1 - row) * (d.h + d.rowGap);
  return { x, y, width: x(map.cols) - d.colGap + d.pad, height: y(-1) - d.rowGap + d.pad };
}

/** The roomiest density at which the whole map fits `room` ({ width, height }, px); when none
 *  does, the densest, which shows the most of it. Without a room (not measured yet), the roomiest. */
export function fitMap(map, room) {
  if (!room?.width || !room?.height) return MAP_DENSITIES[0];
  return MAP_DENSITIES.find((d) => {
    const { width, height } = mapGeometry(map, d);
    return width <= room.width && height <= room.height;
  }) ?? MAP_DENSITIES[MAP_DENSITIES.length - 1];
}
