// Checks for saved-search matching and task paging (npm run build first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { applySearch } from "../dist/tools/search-tools.js";
import { getAllTasks } from "../dist/api/tasks.js";

const now = Math.floor(Date.now() / 1000);
const tasks = [
  { id: 1, title: "Call supplier", tag: "phone", star: 1, priority: 3, duedate: now + 86400 },
  { id: 2, title: "Write report", tag: "", star: 0, priority: 1, duedate: 0 },
  { id: 3, title: "Call bank", tag: "phone", star: 0, priority: 0, duedate: now + 30 * 86400 },
];
const ids = (r) => r.map((t) => t.id);
const search = (bool, rules) => ({ id: 1, name: "t", bool, search: { root: rules } });

test("All: every root rule must match", () => {
  const s = search("All", [
    { field: "title", type: "contains", value: "call" },
    { field: "star", type: "yes", value: "" },
  ]);
  assert.deepEqual(ids(applySearch(tasks, s)), [1]);
});

test("Any: one root rule is enough", () => {
  const s = search("Any", [
    { field: "star", type: "yes", value: "" },
    { field: "priority", type: "is more than", value: "0" },
  ]);
  assert.deepEqual(ids(applySearch(tasks, s)), [1, 2]);
});

test("due in the next 7 days", () => {
  const s = search("All", [{ field: "duedate", type: "is in the next", value: "7" }]);
  assert.deepEqual(ids(applySearch(tasks, s)), [1]);
});

test("unknown rule type or field is an error, not a match-all", () => {
  assert.throws(() => applySearch(tasks, search("All", [{ field: "title", type: "sounds like", value: "x" }])), /unsupported rule/);
  assert.throws(() => applySearch(tasks, search("All", [{ field: "mood", type: "is", value: "x" }])), /unsupported field/);
});

test("getAllTasks pages past 1000 tasks", async () => {
  const total = 2345;
  const calls = [];
  const client = {
    async get(_path, params) {
      calls.push(params.start);
      const start = Number(params.start), num = Number(params.num);
      const n = Math.max(0, Math.min(num, total - start));
      return [{ num: n, total }, ...Array.from({ length: n }, (_, i) => ({ id: start + i }))];
    },
  };
  const all = await getAllTasks(client, { comp: 0 });
  assert.equal(all.length, total);
  assert.deepEqual(calls, ["0", "1000", "2000"]);
});
