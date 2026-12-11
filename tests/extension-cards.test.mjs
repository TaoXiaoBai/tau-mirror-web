import assert from "node:assert/strict";
import test from "node:test";
import { createCardStore, normalizeCard } from "../lib/extension-cards.mjs";

test("what an extension sends is brought into shape, and nonsense is refused", () => {
  assert.deepEqual(normalizeCard({ id: "deploy:1", title: " Deploy to production? ", body: "3 services", options: ["Yes", { value: "no", label: "Not now", description: "Ask again later" }, { label: "" }, null], placement: "side", source: "deployer" }), {
    id: "deploy:1", title: "Deploy to production?", body: "3 services",
    options: [{ value: "Yes", label: "Yes" }, { value: "no", label: "Not now", description: "Ask again later" }],
    input: null, placement: "side", source: "deployer", answer: null,
  });
  assert.equal(normalizeCard({ id: "a", title: "t", placement: "elsewhere" }).placement, "conversation");
  assert.deepEqual(normalizeCard({ id: "a", body: "only a body", input: { placeholder: "why?", multiline: 1 } }).input, { placeholder: "why?", multiline: true });
  assert.equal(normalizeCard({ id: "a", title: "x".repeat(500) }).title.length, 200);
  assert.equal(normalizeCard({ id: "a", title: "t", options: Array.from({ length: 30 }, (_, i) => `o${i}`) }).options.length, 12);
  for (const bad of [null, "card", {}, { id: "", title: "t" }, { id: "has space", title: "t" }, { id: "<img>", title: "t" }, { id: "a" }, { id: "a", title: "  ", body: "\n" }]) {
    assert.equal(normalizeCard(bad), null, JSON.stringify(bad));
  }
});

test("a card is shown, answered once with an offered choice, and closed", () => {
  const changes = [];
  const store = createCardStore({ onChange: (change) => changes.push(change.type === "card" ? `card:${change.card.id}:${change.card.answer?.label ?? "-"}` : `closed:${change.id}`) });
  store.put({ id: "q1", title: "Pick one", options: [{ value: "a", label: "Option A" }, "b"] });
  assert.equal(store.answer("q1", "not offered"), null);
  assert.equal(store.answer("missing", "a"), null);
  assert.deepEqual(store.answer("q1", "a"), { id: "q1", value: "a" });
  assert.equal(store.answer("q1", "b"), null, "one answer only");
  assert.deepEqual(store.list().map((card) => [card.id, card.answer]), [["q1", { value: "a", label: "Option A" }]]);
  assert.equal(store.close("q1"), true);
  assert.equal(store.close("q1"), false);
  assert.deepEqual(changes, ["card:q1:-", "card:q1:Option A", "closed:q1"]);
});

test("free text is accepted only by a card that asks for it; one without a question cannot be answered", () => {
  const store = createCardStore();
  store.put({ id: "note", title: "Build finished", body: "All green." });
  assert.equal(store.answer("note", "anything"), null);
  store.put({ id: "why", title: "Why skip the tests?", input: {} });
  assert.deepEqual(store.answer("why", "They are flaky"), { id: "why", value: "They are flaky" });
  store.put({ id: "both", title: "Choose or explain", options: ["ok"], input: {} });
  assert.equal(store.answer("both", "something else").value, "something else");
});

test("sending a card again replaces it as a new question; the list stays bounded", () => {
  const closed = [];
  const store = createCardStore({ onChange: (change) => { if (change.type === "closed") closed.push(change.id); } });
  store.put({ id: "q", title: "First?", options: ["y"] });
  store.answer("q", "y");
  store.put({ id: "q", title: "Second?", options: ["y", "n"] });
  assert.deepEqual([store.list()[0].title, store.list()[0].answer], ["Second?", null]);
  assert.equal(store.put({ id: "bad id", title: "x" }), null);

  store.put({ id: "open-question", title: "Still waiting", options: ["y"] });
  for (let i = 0; i < 60; i++) store.put({ id: `n${i}`, title: `note ${i}` });
  assert.equal(store.list().length, 40);
  assert.ok(store.list().some((card) => card.id === "open-question"), "an unanswered question outlives plain notes");
  assert.ok(closed.includes("n0"));
  store.clear();
  assert.equal(store.list().length, 0);
});
