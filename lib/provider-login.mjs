// Sign-in to a model provider, driven from a web page.
//
// Pi's sign-in is a conversation: the provider asks questions (an API key, a
// pasted code, a choice between methods) and reports events (a page to open,
// a device code, progress). In the terminal that conversation happens inline.
// Here it is kept as a session the page polls: it reads the events and the
// open question, posts an answer, and reads again until the session ends.
//
// The runtime is whatever offers `login(providerId, type, interaction,
// options)`; nothing here knows about Pi beyond that call.

import { randomBytes } from "node:crypto";

const MAX_EVENTS = 50;

/**
 * @param {{ ttlMs?: number, onDone?: (session: object) => void, loginOptions?: () => object }} [options]
 */
export function createLoginSessions({ ttlMs = 15 * 60 * 1000, onDone, loginOptions } = {}) {
  /** @type {Map<string, any>} */
  const sessions = new Map();

  const view = (session) => ({
    id: session.id,
    provider: session.provider,
    type: session.type,
    state: session.state,
    events: session.events,
    prompt: session.prompt,
    error: session.error,
  });

  function finish(session, state, error = null) {
    if (session.state !== "running") return;
    session.state = state;
    session.error = error;
    session.prompt = null;
    session.answer = null;
    clearTimeout(session.timer);
    if (state !== "done") session.controller.abort();
  }

  function sweep() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (session.state !== "running" && now - session.startedAt > ttlMs) sessions.delete(id);
    }
  }

  /**
   * Start a sign-in. A sign-in already running for the same provider is
   * cancelled: two would fight over the same callback or device code.
   */
  function start(runtime, providerId, type) {
    sweep();
    for (const other of sessions.values()) {
      if (other.provider === providerId && other.state === "running") finish(other, "cancelled");
    }
    const session = {
      id: randomBytes(12).toString("hex"),
      provider: providerId,
      type,
      state: "running",
      events: [],
      prompt: null,
      answer: null,
      error: null,
      controller: new AbortController(),
      startedAt: Date.now(),
      timer: null,
    };
    sessions.set(session.id, session);
    let promptCounter = 0;

    const interaction = {
      signal: session.controller.signal,
      prompt: (prompt) => new Promise((resolve, reject) => {
        if (session.state !== "running") { reject(new Error("cancelled")); return; }
        session.prompt = {
          id: ++promptCounter,
          type: String(prompt?.type || "text"),
          message: String(prompt?.message || ""),
          placeholder: prompt?.placeholder ? String(prompt.placeholder) : undefined,
          options: Array.isArray(prompt?.options) ? prompt.options.map((option) => ({ id: String(option.id), label: String(option.label ?? option.id), description: option.description ? String(option.description) : undefined })) : undefined,
        };
        session.answer = (value) => { session.prompt = null; session.answer = null; resolve(value); };
        const onAbort = () => { session.prompt = null; session.answer = null; reject(new Error("cancelled")); };
        session.controller.signal.addEventListener("abort", onAbort, { once: true });
        prompt?.signal?.addEventListener?.("abort", onAbort, { once: true });
      }),
      notify: (event) => {
        if (session.state !== "running" || !event || typeof event !== "object") return;
        // Progress replaces the previous progress line; the rest is a short log.
        if (event.type === "progress" && session.events[session.events.length - 1]?.type === "progress") session.events.pop();
        session.events.push(event);
        if (session.events.length > MAX_EVENTS) session.events.shift();
      },
    };

    session.timer = setTimeout(() => finish(session, "error", "Sign-in timed out"), ttlMs);
    session.timer.unref?.();
    session.done = Promise.resolve()
      .then(() => runtime.login(providerId, type, interaction, { signal: session.controller.signal, ...(loginOptions?.() || {}) }))
      .then(() => {
        if (session.state !== "running") return;
        finish(session, "done");
        onDone?.(view(session));
      })
      .catch((error) => {
        finish(session, session.controller.signal.aborted ? "cancelled" : "error", String(error?.message || error || "Sign-in failed"));
        if (session.state === "cancelled") session.error = null;
      });
    return view(session);
  }

  function get(id) {
    const session = sessions.get(id);
    return session ? view(session) : null;
  }

  /** @returns {object | null | false} the session, null when unknown, false when nothing waits for that answer */
  function answer(id, promptId, value) {
    const session = sessions.get(id);
    if (!session) return null;
    if (!session.answer || !session.prompt || Number(promptId) !== session.prompt.id) return false;
    session.answer(String(value ?? ""));
    return view(session);
  }

  function cancel(id) {
    const session = sessions.get(id);
    if (!session) return null;
    finish(session, "cancelled");
    return view(session);
  }

  /** For tests: resolves when the sign-in has settled. */
  function settled(id) {
    return sessions.get(id)?.done ?? Promise.resolve();
  }

  return { start, get, answer, cancel, settled, size: () => sessions.size };
}
