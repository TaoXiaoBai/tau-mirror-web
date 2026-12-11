import assert from "node:assert/strict";
import test from "node:test";
import { describeBranches } from "../lib/session-branches.mjs";

const user = (id, parentId, text) => ({ type: "message", id, parentId, timestamp: `t-${id}`, message: { role: "user", content: text } });
const reply = (id, parentId, text = "ok") => ({ type: "message", id, parentId, timestamp: `t-${id}`, message: { role: "assistant", content: [{ type: "text", text }] } });

// u1 ─ a1 ─ u2 ─ a2 ─ u3 ─ a3          (first conversation)
//          └ u2b ─ a2b ─ u3b ─ a3b      (u2 edited)
//                      └ u3c ─ a3c      (u3b edited)
const tree = [
  user("u1", null, "first question"), reply("a1", "u1"),
  user("u2", "a1", "second question"), reply("a2", "u2"), user("u3", "a2", "third"), reply("a3", "u3"),
  user("u2b", "a1", "second question,   reworded\nwith a line break"), reply("a2b", "u2b"), user("u3b", "a2b", "third again"), reply("a3b", "u3b"),
  user("u3c", "a2b", [{ type: "text", text: "third, another way" }, { type: "image", data: "…" }]), reply("a3c", "u3c"),
];

test("a session without branches has a path and nothing else", () => {
  const linear = tree.slice(0, 6);
  assert.deepEqual(describeBranches(linear, "a3"), { path: ["u1", "a1", "u2", "a2", "u3", "a3"], hasBranches: false, points: [] });
  assert.deepEqual(describeBranches([], null), { path: [], hasBranches: false, points: [] });
});

test("the path follows parents from the leaf, and each split is listed with its options", () => {
  const info = describeBranches(tree, "a3c");
  assert.deepEqual(info.path, ["u1", "a1", "u2b", "a2b", "u3c", "a3c"]);
  assert.equal(info.hasBranches, true);
  assert.equal(info.points.length, 2);

  const [second, third] = info.points;
  assert.deepEqual([second.at, second.anchor, second.active], ["a1", "u2b", 1]);
  assert.deepEqual(second.options, [
    { id: "u2", leaf: "a3", preview: "second question", timestamp: "t-u2" },
    // The newest end of the reworded branch is the latest edit below it.
    { id: "u2b", leaf: "a3c", preview: "second question, reworded with a line break", timestamp: "t-u2b" },
  ]);
  assert.deepEqual([third.at, third.anchor, third.active], ["a2b", "u3c", 1]);
  assert.deepEqual(third.options.map((option) => [option.id, option.leaf, option.preview]), [["u3b", "a3b", "third again"], ["u3c", "a3c", "third, another way"]]);
});

test("on the older branch the same split shows the other option as active", () => {
  const info = describeBranches(tree, "a3");
  assert.deepEqual(info.path, ["u1", "a1", "u2", "a2", "u3", "a3"]);
  assert.equal(info.points.length, 1, "the split inside the other branch is not on this path");
  assert.deepEqual([info.points[0].anchor, info.points[0].active], ["u2", 0]);
});

test("standing where a message was taken back for editing: the branches ahead are offered at the end", () => {
  const info = describeBranches(tree, "a1");
  assert.deepEqual(info.path, ["u1", "a1"]);
  assert.deepEqual(info.points, [{ at: "a1", anchor: null, active: -1, options: [
    { id: "u2", leaf: "a3", preview: "second question", timestamp: "t-u2" },
    { id: "u2b", leaf: "a3c", preview: "second question, reworded with a line break", timestamp: "t-u2b" },
  ] }]);
});

test("the very first message can be edited too: the conversations are separate roots", () => {
  const roots = [user("u1", null, "one way to start"), reply("a1", "u1"), user("v1", null, "another way"), reply("b1", "v1")];
  const before = describeBranches(roots, null);
  assert.deepEqual(before.path, []);
  assert.deepEqual(before.points.map((point) => [point.at, point.anchor, point.active, point.options.map((option) => option.leaf)]), [[null, null, -1, ["a1", "b1"]]]);
  const second = describeBranches(roots, "b1");
  assert.deepEqual(second.points.map((point) => [point.at, point.anchor, point.active]), [[null, "v1", 1]]);
});

test("a split that does not start with a user message hangs on the next user message of the path", () => {
  const entries = [user("u1", null, "q"), reply("a1", "u1"),
    { type: "model_change", id: "m1", parentId: "a1" }, user("u2", "m1", "after switching model"), reply("a2", "u2"),
    user("u2x", "a1", "the other try"), reply("a2x", "u2x")];
  const info = describeBranches(entries, "a2");
  assert.deepEqual(info.points.map((point) => [point.at, point.anchor, point.active, point.options.map((option) => option.preview)]), [["a1", "u2", 0, ["after switching model", "the other try"]]]);
});

test("side branches without any message are not offered", () => {
  const entries = [user("u1", null, "q"), reply("a1", "u1"), user("u2", "a1", "kept"), reply("a2", "u2"),
    { type: "model_change", id: "m1", parentId: "a1" }, { type: "thinking_level_change", id: "m2", parentId: "m1" }];
  assert.deepEqual(describeBranches(entries, "a2").points, []);
  // Standing on such a branch still shows the way back.
  const onIt = describeBranches(entries, "m2");
  assert.deepEqual(onIt.points.map((point) => [point.anchor, point.active, point.options.map((option) => option.id)]), [[null, 1, ["u2", "m1"]]]);
});

test("damaged files do not hang it: unknown leaf, missing parent, a cycle", () => {
  assert.deepEqual(describeBranches(tree, "nope").path, []);
  assert.deepEqual(describeBranches([reply("a9", "gone"), user("u9", "a9", "x")], "u9").path, ["a9", "u9"]);
  const cycle = [{ type: "message", id: "x", parentId: "y", message: { role: "user", content: "x" } }, { type: "message", id: "y", parentId: "x", message: { role: "assistant", content: "y" } }];
  const info = describeBranches(cycle, "x");
  assert.equal(info.path.length, 2);
  assert.ok(Array.isArray(info.points));
});
