// Cards other extensions put on the page.
//
// An extension running next to Tau can show a card in the conversation or in
// the side panel, with a body and, when it wants an answer, choices or a
// text field. It talks to Tau over Pi's shared event bus:
//
//   pi.events.emit("tau:card", { id, title, body, options, input, placement })
//   pi.events.emit("tau:card:close", { id })
//   pi.events.on("tau:card:response", ({ id, value }) => …)
//
// This module is the bookkeeping: what a card may contain, which ones are
// open, and what an answer does to one. It knows nothing about Pi.

const MAX_CARDS = 40;
const MAX_OPTIONS = 12;
const text = (value, max) => String(value ?? "").replace(/\u0000/g, "").slice(0, max);

/**
 * Bring whatever an extension sent into the shape the page draws.
 * @returns {object | null} null when it is not a usable card
 */
export function normalizeCard(input) {
  if (!input || typeof input !== "object") return null;
  const id = text(input.id, 80).trim();
  if (!/^[\w.:-]+$/.test(id)) return null;
  const title = text(input.title, 200).trim();
  const body = text(input.body, 20_000);
  if (!title && !body.trim()) return null;
  const options = [];
  for (const option of Array.isArray(input.options) ? input.options.slice(0, MAX_OPTIONS) : []) {
    const value = typeof option === "string" ? option : option?.value ?? option?.id ?? option?.label;
    const label = typeof option === "string" ? option : option?.label ?? option?.value ?? option?.id;
    if (value === undefined || value === null || String(label ?? "").trim() === "") continue;
    options.push({ value: text(value, 500), label: text(label, 200).trim(), ...(option?.description ? { description: text(option.description, 300) } : {}) });
  }
  const wantsInput = !!input.input;
  return {
    id,
    title,
    body,
    options,
    input: wantsInput ? { placeholder: text(input.input?.placeholder, 200), multiline: !!input.input?.multiline } : null,
    placement: input.placement === "side" ? "side" : "conversation",
    source: text(input.source, 60).trim(),
    answer: null,
  };
}

export function createCardStore({ onChange } = {}) {
  /** @type {Map<string, any>} */
  const cards = new Map();

  return {
    /** Show a card, or replace the one with the same id (its answer is forgotten: it is a new question). */
    put(input) {
      const card = normalizeCard(input);
      if (!card) return null;
      if (!cards.has(card.id) && cards.size >= MAX_CARDS) {
        // Make room by dropping the oldest card that has been dealt with,
        // or failing that the oldest one.
        const victim = [...cards.values()].find((item) => item.answer !== null || (item.options.length === 0 && !item.input)) || cards.values().next().value;
        cards.delete(victim.id);
        onChange?.({ type: "closed", id: victim.id });
      }
      cards.delete(card.id);
      cards.set(card.id, card);
      onChange?.({ type: "card", card });
      return card;
    },
    close(id) {
      if (!cards.delete(String(id))) return false;
      onChange?.({ type: "closed", id: String(id) });
      return true;
    },
    /**
     * Record the answer the page sent. Only a card that asks something can
     * be answered, once, and a choice has to be one that was offered.
     * @returns {{ id: string, value: string } | null}
     */
    answer(id, value) {
      const card = cards.get(String(id));
      if (!card || card.answer !== null) return null;
      const given = text(value, 20_000);
      const chosen = card.options.find((option) => option.value === given);
      if (!chosen && !card.input) return null;
      card.answer = { value: given, label: chosen ? chosen.label : given };
      onChange?.({ type: "card", card });
      return { id: card.id, value: given };
    },
    list: () => [...cards.values()],
    clear() {
      for (const id of [...cards.keys()]) { cards.delete(id); onChange?.({ type: "closed", id }); }
    },
  };
}
