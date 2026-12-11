import assert from "node:assert/strict";
import test from "node:test";
import { createLoginSessions } from "../lib/provider-login.mjs";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A provider whose sign-in is whatever the given script does with the interaction. */
const runtimeWith = (script, calls = []) => ({
  login: async (providerId, type, interaction, options) => { calls.push({ providerId, type, options }); return script(interaction, options); },
});

test("an API key sign-in: one hidden question, then done", async () => {
  const done = [];
  const stored = [];
  const sessions = createLoginSessions({ onDone: (session) => done.push(session.provider) });
  const runtime = runtimeWith(async (interaction) => { stored.push(await interaction.prompt({ type: "secret", message: "Enter the API key" })); });
  let session = sessions.start(runtime, "acme", "api_key");
  assert.equal(session.state, "running");
  await tick();
  session = sessions.get(session.id);
  assert.deepEqual(session.prompt, { id: 1, type: "secret", message: "Enter the API key", placeholder: undefined, options: undefined });

  assert.equal(sessions.answer(session.id, 7, "x"), false, "an answer to a question that is not open is refused");
  assert.equal(sessions.answer("nope", 1, "x"), null);
  assert.equal(sessions.answer(session.id, 1, "sk-123").prompt, null);
  await sessions.settled(session.id);
  assert.equal(sessions.get(session.id).state, "done");
  assert.deepEqual(stored, ["sk-123"]);
  assert.deepEqual(done, ["acme"]);
  // The key is not kept on the session the page reads.
  assert.equal(JSON.stringify(sessions.get(session.id)).includes("sk-123"), false);
});

test("a browser sign-in: choice, page to open, progress, pasted code", async () => {
  const sessions = createLoginSessions({ loginOptions: () => ({ getDeviceId: () => "device-1" }) });
  const calls = [];
  const runtime = runtimeWith(async (interaction, options) => {
    assert.equal(options.getDeviceId(), "device-1");
    const method = await interaction.prompt({ type: "select", message: "How?", options: [{ id: "browser", label: "Browser", description: "Opens a page" }, { id: "device", label: "Device code" }] });
    interaction.notify({ type: "auth_url", url: "https://example.com/auth", instructions: "Sign in there" });
    interaction.notify({ type: "progress", message: "Waiting 1" });
    interaction.notify({ type: "progress", message: "Waiting 2" });
    const code = await interaction.prompt({ type: "manual_code", message: "Paste the code", placeholder: "code" });
    if (method !== "browser" || code !== "abc") throw new Error("That code is not valid");
  }, calls);
  const { id } = sessions.start(runtime, "acme", "oauth");
  await tick();
  assert.deepEqual(sessions.get(id).prompt.options, [{ id: "browser", label: "Browser", description: "Opens a page" }, { id: "device", label: "Device code", description: undefined }]);
  sessions.answer(id, 1, "browser");
  await tick();
  let session = sessions.get(id);
  assert.deepEqual(session.events.map((event) => [event.type, event.message || event.url]), [["auth_url", "https://example.com/auth"], ["progress", "Waiting 2"]], "progress keeps its latest line only");
  assert.deepEqual([session.prompt.id, session.prompt.type, session.prompt.placeholder], [2, "manual_code", "code"]);
  sessions.answer(id, 2, "wrong");
  await sessions.settled(id);
  session = sessions.get(id);
  assert.deepEqual([session.state, session.error, session.prompt], ["error", "That code is not valid", null]);
  assert.equal(calls[0].type, "oauth");
});

test("cancelling ends the provider's wait and is not reported as a failure", async () => {
  const sessions = createLoginSessions();
  let aborted = false;
  const runtime = runtimeWith(async (interaction) => {
    interaction.signal.addEventListener("abort", () => { aborted = true; });
    interaction.notify({ type: "device_code", userCode: "ABCD-1234", verificationUri: "https://example.com/device" });
    await interaction.prompt({ type: "text", message: "Type the word" });
  });
  const { id } = sessions.start(runtime, "acme", "oauth");
  await tick();
  assert.equal(sessions.get(id).events[0].userCode, "ABCD-1234");
  assert.equal(sessions.cancel(id).state, "cancelled");
  await sessions.settled(id);
  assert.deepEqual([sessions.get(id).state, sessions.get(id).error, aborted], ["cancelled", null, true]);
  assert.equal(sessions.answer(id, 1, "late"), false);
  assert.equal(sessions.cancel("nope"), null);
});

test("a second sign-in for the same provider replaces the first; other providers are left alone", async () => {
  const sessions = createLoginSessions();
  const waiting = runtimeWith(async (interaction) => { await interaction.prompt({ type: "text", message: "?" }); });
  const first = sessions.start(waiting, "acme", "oauth");
  const other = sessions.start(waiting, "globex", "oauth");
  await tick();
  const second = sessions.start(waiting, "acme", "api_key");
  await tick();
  assert.equal(sessions.get(first.id).state, "cancelled");
  assert.equal(sessions.get(other.id).state, "running");
  assert.equal(sessions.get(second.id).state, "running");
  sessions.cancel(other.id); sessions.cancel(second.id);
});

test("a sign-in nobody finishes times out, and old sessions are forgotten", async () => {
  const sessions = createLoginSessions({ ttlMs: 30 });
  const waiting = runtimeWith(async (interaction) => { await interaction.prompt({ type: "text", message: "?" }); });
  const { id } = sessions.start(waiting, "acme", "oauth");
  await new Promise((resolve) => setTimeout(resolve, 60));
  await sessions.settled(id);
  assert.deepEqual([sessions.get(id).state, sessions.get(id).error], ["error", "Sign-in timed out"]);
  // Starting another one clears what is finished and past its time.
  const next = sessions.start(runtimeWith(async () => {}), "globex", "api_key");
  await sessions.settled(next.id);
  assert.equal(sessions.get(id), null);
  assert.equal(sessions.get(next.id).state, "done");
});

test("events after the end, and things that are not events, are ignored", async () => {
  const sessions = createLoginSessions();
  let late;
  const runtime = runtimeWith(async (interaction) => { late = interaction; interaction.notify(null); interaction.notify("text"); interaction.notify({ type: "info", message: "hello" }); });
  const { id } = sessions.start(runtime, "acme", "oauth");
  await sessions.settled(id);
  late.notify({ type: "info", message: "too late" });
  assert.deepEqual(sessions.get(id).events, [{ type: "info", message: "hello" }]);
  await assert.rejects(late.prompt({ type: "text", message: "too late" }));
});
