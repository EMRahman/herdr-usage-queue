import { describe, expect, test } from "bun:test";
import { dependencyMap, fitMap, mapDrop, mapGeometry, MAP_DENSITIES } from "../herdr-app/mods/usage-queue/graph.js";

const route = { agent: "claude", model: "sonnet", effort: "medium" };
const job = (id, priority = 2, after = null) => ({ id, title: id.toUpperCase(), hash: id, priority, createdAt: priority, after });
const queued = (id) => ({ approval: { hash: id, route } });
const working = (id, at = 1) => ({ approval: { hash: id, route }, launched: { hash: id, at, pr: { mode: "merge", phase: "in-review" } } });
const merged = (id, at = 1) => ({ approval: { hash: id, route }, launched: { hash: id, at, pr: { mode: "merge", phase: "merged" } } });
// [column, row from the bottom, stage]
const place = (map) => Object.fromEntries(map.nodes.map((n) => [n.job.id, [n.col, n.row, n.stage]]));

describe("dependency map", () => {
  test("a chain stands in one column: merged at the bottom, then working, then waiting, latest on top", () => {
    const jobs = [job("a"), job("b", 2, "a"), job("c", 2, "b"), job("d", 2, "c")];
    const state = { jobs: { a: merged("a"), b: working("b"), c: queued("c") } };
    const map = dependencyMap(jobs, state);
    expect(place(map)).toEqual({ a: [0, 0, "done"], b: [0, 1, "working"], c: [0, 2, "waiting"], d: [0, 3, "waiting"] });
    expect(map.edges).toEqual([
      { from: "c", to: "d", met: false },
      { from: "b", to: "c", met: false },
      { from: "a", to: "b", met: true },
    ]);
    expect(map.counts).toEqual({ working: 1, waiting: 2, done: 1 });
    expect([map.cols, map.rows]).toEqual([1, 4]);
    expect(map.bands).toEqual([
      { stage: "done", from: 0, to: 0 },
      { stage: "working", from: 1, to: 1 },
      { stage: "waiting", from: 2, to: 3 },
    ]);
  });

  test("bands line up across trees; siblings stand side by side; trees with work going on come first", () => {
    const jobs = [job("done"), job("root"), job("x", 1, "root"), job("y", 2, "root"), job("later", 2, "y"), job("solo", 3)];
    const state = { jobs: { done: merged("done", 9), root: working("root") } };
    const map = dependencyMap(jobs, state);
    expect(place(map)).toEqual({
      root: [0, 1, "working"], x: [0, 2, "waiting"], y: [1, 2, "waiting"], later: [1, 3, "waiting"],
      solo: [2, 2, "waiting"],
      done: [3, 0, "done"],
    });
    expect(map.bands.map((b) => b.stage)).toEqual(["done", "working", "waiting"]);
  });

  test("finished dependencies stack too: a merged job above the merged job it waited for", () => {
    const jobs = [job("first"), job("second", 2, "first"), job("next", 2, "second")];
    const state = { jobs: { first: merged("first"), second: merged("second", 2) } };
    const map = dependencyMap(jobs, state);
    expect(place(map)).toEqual({ first: [0, 0, "done"], second: [0, 1, "done"], next: [0, 2, "waiting"] });
    expect(map.bands).toEqual([{ stage: "done", from: 0, to: 1 }, { stage: "waiting", from: 2, to: 2 }]);
  });

  test("a job whose job is gone is a root; a hand-made loop still shows every job once", () => {
    expect(place(dependencyMap([job("a", 2, "missing")], { jobs: {} }))).toEqual({ a: [0, 0, "waiting"] });

    const loop = dependencyMap([job("a", 1, "b"), job("b", 2, "a")], { jobs: {} });
    expect(loop.nodes).toHaveLength(2);
    expect(loop.edges).toHaveLength(1);
    expect(new Set(loop.nodes.map((n) => n.row)).size).toBe(2);
  });

  test("a dependency chosen in the allocation wins over the file's", () => {
    const jobs = [job("a"), job("b"), job("c", 2, "a")];
    const state = { jobs: { c: { approval: { hash: "c", route, after: "b" } } } };
    expect(dependencyMap(jobs, state).edges).toEqual([{ from: "b", to: "c", met: false }]);
  });
});

describe("dragging a job on the map", () => {
  const jobs = [job("a"), job("b", 2, "a"), job("c", 2, "b"), job("d"), job("m"), job("w")];
  const state = { jobs: { m: merged("m"), w: working("w") } };
  const byId = (id) => jobs.find((j) => j.id === id);

  test("dropped on another job, it waits for that one; on Remove dependency (null), for nothing", () => {
    expect(mapDrop(byId("d"), "a", jobs, state)).toEqual({ after: "a" });
    expect(mapDrop(byId("c"), "w", jobs, state)).toEqual({ after: "w" });
    expect(mapDrop(byId("c"), null, jobs, state)).toEqual({ after: null });
  });

  test("dropped on itself, on what it already waits for, or on Remove dependency when it waits for nothing: no change", () => {
    expect(mapDrop(byId("c"), "c", jobs, state)).toBeNull();
    expect(mapDrop(byId("c"), "b", jobs, state)).toBeNull();
    expect(mapDrop(byId("d"), null, jobs, state)).toBeNull();
  });

  test("a saved allocation's wait counts: that's what the drop changes", () => {
    const allocated = { jobs: { ...state.jobs, d: { approval: { hash: "d", route, after: "a" } } } };
    expect(mapDrop(byId("d"), "a", jobs, allocated)).toBeNull();
    expect(mapDrop(byId("d"), null, jobs, allocated)).toEqual({ after: null });
  });

  test("dropped on a job that waits for it, it moves past that job instead of making a loop", () => {
    // b waits for a: a dropped on b now waits for b, and b for what a waited for (nothing).
    expect(mapDrop(byId("a"), "b", jobs, state)).toEqual({ after: "b", moved: { job: byId("b"), after: null } });
    // c waits for b, b for a: a dropped on c goes to the end, and b, next in line, takes over.
    expect(mapDrop(byId("a"), "c", jobs, state)).toEqual({ after: "c", moved: { job: byId("b"), after: null } });
    // Mid-chain: b dropped on c, so c waits for a (what b waited for) and b for c.
    expect(mapDrop(byId("b"), "c", jobs, state)).toEqual({ after: "c", moved: { job: byId("c"), after: "a" } });
  });

  test("moving past hands on a wait for a job not in the queue yet, so it still blocks; a deleted or finished one isn't", () => {
    const pending = [job("a", 2, "later"), job("b", 2, "a")];
    expect(mapDrop(pending[0], "b", pending, { jobs: {} }).moved).toEqual({ job: pending[1], after: "later" });
    expect(mapDrop(pending[0], "b", pending, { jobs: {}, deleted: { later: 1 } }).moved).toEqual({ job: pending[1], after: null });
    const done = [job("m"), job("a", 2, "m"), job("b", 2, "a")];
    expect(mapDrop(done[1], "b", done, { jobs: { m: merged("m") } }).moved).toEqual({ job: done[2], after: null });
  });

  test("moving past keeps a launched job's wait: refused", () => {
    const launchedChild = { jobs: { ...state.jobs, b: working("b") } };
    expect(mapDrop(byId("a"), "b", jobs, launchedChild).refused).toMatch(/B has launched/);
  });

  test("refused: a finished job, or a job that has launched", () => {
    expect(mapDrop(byId("d"), "m", jobs, state).refused).toMatch(/M is finished/);
    expect(mapDrop(byId("w"), "d", jobs, state).refused).toMatch(/W has launched/);
  });
});

describe("fitting the map to its room", () => {
  // Two chains of three, side by side, and a solo job: 3 columns, 3 rows.
  const jobs = [job("a"), job("b", 2, "a"), job("c", 2, "b"), job("d"), job("e", 2, "d"), job("f", 2, "e"), job("g")];
  const map = dependencyMap(jobs, { jobs: {} });
  const size = (name) => {
    const { width, height } = mapGeometry(map, MAP_DENSITIES.find((d) => d.name === name));
    return { width, height };
  };

  test("roomy when it fits, or before the room is measured", () => {
    expect(fitMap(map, size("roomy")).name).toBe("roomy");
    expect(fitMap(map, { width: 4000, height: 4000 }).name).toBe("roomy");
    expect(fitMap(map, null).name).toBe("roomy");
    expect(fitMap(map, { width: 0, height: 0 }).name).toBe("roomy");
  });

  test("tighter steps as the room shrinks, in either direction", () => {
    const roomy = size("roomy");
    expect(fitMap(map, { width: roomy.width - 1, height: roomy.height }).name).toBe("compact");
    expect(fitMap(map, { width: roomy.width, height: roomy.height - 1 }).name).toBe("compact");
    expect(fitMap(map, size("dense")).name).toBe("dense");
  });

  test("densest when nothing fits: it shows the most", () => {
    expect(fitMap(map, { width: 100, height: 100 }).name).toBe("dense");
  });

  test("each step is smaller than the one before", () => {
    const sizes = MAP_DENSITIES.map((d) => mapGeometry(map, d));
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i].width).toBeLessThan(sizes[i - 1].width);
      expect(sizes[i].height).toBeLessThan(sizes[i - 1].height);
    }
  });
});
