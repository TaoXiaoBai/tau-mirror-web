// What extensions show on the page.
//
//   • Questions from an extension (choose, confirm, type, edit) appear as
//     cards in the conversation and stay there with the answer given, in
//     place of a dialog that vanishes.
//   • Cards an extension posts to Tau directly: in the conversation or in
//     the side panel.
//   • Widgets and status lines extensions keep on screen: in the side panel.
//
// Loaded the first time an extension shows something.

import { addStrings, t } from './i18n.js';
import { paneStylesReady } from './pane-style.js';
import { renderMarkdown } from './markdown.js';

addStrings({
  en: {
    extAsks: "An extension asks",
    extChoose: "Choose one",
    extYes: "Yes",
    extNo: "No",
    extSubmit: "Submit",
    extAnswer: "Your answer: {value}",
    extAnsweredElsewhere: "Answered in another window: {value}",
    extCancelled: "Cancelled",
    extTimedOut: "No answer in time; the extension went on without one",
    extTimeLeft: "{n} s left",
    extEmptyAnswer: "(empty)",
    extPanel: "Extensions",
    extPanelEmpty: "Nothing from extensions right now.",
    extWidgets: "Widgets",
    extStatus: "Status",
    extFrom: "from {name}",
  },
  zh: {
    extAsks: "扩展想问你",
    extChoose: "请选择",
    extYes: "是",
    extNo: "否",
    extSubmit: "提交",
    extAnswer: "你的回答：{value}",
    extAnsweredElsewhere: "已在另一个窗口回答：{value}",
    extCancelled: "已取消",
    extTimedOut: "超时未回答，扩展已自行继续",
    extTimeLeft: "还剩 {n} 秒",
    extEmptyAnswer: "（空）",
    extPanel: "扩展",
    extPanelEmpty: "扩展目前没有要显示的内容。",
    extWidgets: "小组件",
    extStatus: "状态",
    extFrom: "来自 {name}",
  },
  ko: {
    extAsks: "확장이 묻습니다",
    extChoose: "하나를 선택하세요",
    extYes: "예",
    extNo: "아니요",
    extSubmit: "제출",
    extAnswer: "내 답변: {value}",
    extAnsweredElsewhere: "다른 창에서 답변함: {value}",
    extCancelled: "취소됨",
    extTimedOut: "시간 안에 답변이 없어 확장이 답변 없이 진행했습니다",
    extTimeLeft: "{n}초 남음",
    extEmptyAnswer: "(비어 있음)",
    extPanel: "확장",
    extPanelEmpty: "지금은 확장이 보낸 내용이 없습니다.",
    extWidgets: "위젯",
    extStatus: "상태",
    extFrom: "{name}에서 보냄",
  },
  'zh-TW': {
    extAsks: "擴充套件想問你",
    extChoose: "請選擇",
    extYes: "是",
    extNo: "否",
    extSubmit: "提交",
    extAnswer: "你的回答：{value}",
    extAnsweredElsewhere: "已在另一個視窗回答：{value}",
    extCancelled: "已取消",
    extTimedOut: "超時未回答，擴充套件已自行繼續",
    extTimeLeft: "還剩 {n} 秒",
    extEmptyAnswer: "（空）",
    extPanel: "擴充套件",
    extPanelEmpty: "擴充套件目前沒有要顯示的內容。",
    extWidgets: "小元件",
    extStatus: "狀態",
    extFrom: "來自 {name}",
  },
});

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};
const button = (label, className, handler) => {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
};
// Terminal colour codes mean nothing here.
const plain = (line) => String(line ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');

/**
 * @param {{
 *   mount: (node: HTMLElement) => void,          put a card at the end of the conversation
 *   respond: (id: string, answer: object) => void,   answer an extension's question
 *   answerCard: (id: string, value: string) => Promise<boolean>,
 *   panel: HTMLElement, toggle: HTMLElement, badge: HTMLElement,
 *   onAttention?: (node: HTMLElement) => void,
 * }} options
 */
export function createExtensionSurface({ mount, respond, answerCard, panel, toggle, badge, onAttention }) {
  const questions = new Map();   // request id → { node, finish }
  const cards = new Map();       // card id → { card, node }
  const widgets = new Map();     // key → { lines, placement }
  const statuses = new Map();    // key → text
  const ready = paneStylesReady();

  // ── Questions from extensions ───────────────────────────────────────
  function question(request) {
    if (questions.has(request.id)) return;
    const node = el('section', 'ext-card ext-question');
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', t('extAsks'));
    node.appendChild(el('div', 'ext-card-kicker', t('extAsks')));
    node.appendChild(el('div', 'ext-card-title', request.title || t('extChoose')));
    if (request.message) node.appendChild(el('p', 'ext-card-text', request.message));
    const controls = el('div', 'ext-card-controls');
    node.appendChild(controls);
    const outcome = el('div', 'ext-card-outcome');
    outcome.hidden = true;
    node.appendChild(outcome);

    let timer = null;
    let done = false;
    const finish = (text, { state = 'answered' } = {}) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      controls.remove();
      node.querySelector('.ext-card-timer')?.remove();
      node.classList.add('is-done', `is-${state}`);
      outcome.textContent = text;
      outcome.hidden = false;
    };
    const answer = (payload, shown) => {
      if (done) return;
      respond(request.id, payload);
      finish(payload.cancelled ? t('extCancelled') : t('extAnswer', { value: shown }), { state: payload.cancelled ? 'cancelled' : 'answered' });
    };
    const cancel = () => button(t('cancel'), 'ext-btn', () => answer({ cancelled: true }));

    if (request.method === 'select') {
      const list = el('div', 'ext-options');
      for (const option of request.options || []) list.appendChild(button(String(option), 'ext-btn ext-option', () => answer({ value: option }, String(option))));
      controls.append(list, cancel());
    } else if (request.method === 'confirm') {
      controls.append(
        button(t('extYes'), 'ext-btn primary', () => answer({ confirmed: true }, t('extYes'))),
        button(t('extNo'), 'ext-btn', () => answer({ confirmed: false }, t('extNo'))),
      );
    } else {
      const multiline = request.method === 'editor';
      const field = el(multiline ? 'textarea' : 'input', 'ext-field');
      if (multiline) { field.rows = 6; field.value = request.prefill || ''; }
      else { field.type = 'text'; field.placeholder = request.placeholder || ''; }
      field.setAttribute('aria-label', request.title || t('extAsks'));
      const submit = () => answer({ value: field.value }, field.value.trim() ? (field.value.length > 120 ? `${field.value.slice(0, 120)}…` : field.value) : t('extEmptyAnswer'));
      field.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Enter' && (!multiline || event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); }
        // Keys typed here are for the answer, not shortcuts of the page.
        event.stopPropagation();
      });
      const row = el('div', 'ext-actions');
      row.append(button(t('extSubmit'), 'ext-btn primary', submit), cancel());
      controls.append(field, row);
    }

    // Pi stops waiting by itself after the time-out; the card only shows it.
    const timeout = Number(request.timeout);
    if (Number.isFinite(timeout) && timeout > 0) {
      const until = Date.now() + timeout;
      const clock = el('div', 'ext-card-timer');
      const tick = () => {
        const left = Math.ceil((until - Date.now()) / 1000);
        if (left <= 0) { finish(t('extTimedOut'), { state: 'timeout' }); return; }
        clock.textContent = t('extTimeLeft', { n: left });
      };
      tick();
      timer = setInterval(tick, 1000);
      node.insertBefore(clock, controls);
    }

    questions.set(request.id, { node, finish });
    void ready.then(() => {
      mount(node);
      onAttention?.(node);
      if (!done) (node.querySelector('.ext-field') || node.querySelector('.ext-btn'))?.focus({ preventScroll: true });
    });
  }

  function questionResolved(event) {
    const entry = questions.get(event.id);
    if (!entry) return;
    const value = event.cancelled ? null : event.confirmed !== undefined ? t(event.confirmed ? 'extYes' : 'extNo') : String(event.value ?? '');
    entry.finish(value === null ? t('extCancelled') : t('extAnsweredElsewhere', { value: value || t('extEmptyAnswer') }), { state: value === null ? 'cancelled' : 'answered' });
  }

  // ── Cards posted to Tau ─────────────────────────────────────────────
  function buildCard(card) {
    const node = el('section', `ext-card ext-posted${card.answer ? ' is-done is-answered' : ''}`);
    node.dataset.cardId = card.id;
    if (card.source) node.appendChild(el('div', 'ext-card-kicker', t('extFrom', { name: card.source })));
    if (card.title) node.appendChild(el('div', 'ext-card-title', card.title));
    if (card.body.trim()) {
      const body = el('div', 'ext-card-body message-content');
      // Through the same sanitising renderer as chat messages.
      body.innerHTML = renderMarkdown(card.body);
      node.appendChild(body);
    }
    if (card.answer) {
      node.appendChild(el('div', 'ext-card-outcome', t('extAnswer', { value: card.answer.label || t('extEmptyAnswer') })));
      return node;
    }
    if (card.options.length === 0 && !card.input) return node;
    const controls = el('div', 'ext-card-controls');
    const send = async (value) => {
      for (const control of controls.querySelectorAll('button, input, textarea')) control.disabled = true;
      // The answered card comes back from the server and replaces this one.
      if (!(await answerCard(card.id, value))) for (const control of controls.querySelectorAll('button, input, textarea')) control.disabled = false;
    };
    if (card.options.length > 0) {
      const list = el('div', 'ext-options');
      for (const option of card.options) {
        const choice = button(option.label, 'ext-btn ext-option', () => send(option.value));
        if (option.description) choice.title = option.description;
        list.appendChild(choice);
      }
      controls.appendChild(list);
    }
    if (card.input) {
      const field = el(card.input.multiline ? 'textarea' : 'input', 'ext-field');
      if (card.input.multiline) field.rows = 4; else field.type = 'text';
      field.placeholder = card.input.placeholder || '';
      field.setAttribute('aria-label', card.title || t('extAsks'));
      field.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Enter' && (!card.input.multiline || event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(field.value); }
        event.stopPropagation();
      });
      const row = el('div', 'ext-actions');
      row.appendChild(button(t('extSubmit'), 'ext-btn primary', () => send(field.value)));
      controls.append(field, row);
    }
    node.appendChild(controls);
    return node;
  }

  function putCard(card) {
    const previous = cards.get(card.id);
    const node = buildCard(card);
    cards.set(card.id, { card, node });
    void ready.then(() => {
      if (cards.get(card.id)?.node !== node) return;   // replaced again meanwhile
      if (card.placement === 'side') {
        if (previous?.node.isConnected && previous.card.placement === 'side') previous.node.replaceWith(node);
        else { previous?.node.remove(); renderPanel(); }
      } else if (previous?.node.isConnected && previous.card.placement !== 'side') {
        previous.node.replaceWith(node);
      } else {
        previous?.node.remove();
        mount(node);
        if (!card.answer && (card.options.length > 0 || card.input)) onAttention?.(node);
      }
      updateToggle();
    });
  }

  function closeCard(id) {
    const entry = cards.get(id);
    if (!entry) return;
    cards.delete(id);
    entry.node.remove();
    renderPanel();
  }

  function syncCards(list) {
    const ids = new Set((list || []).map((card) => card.id));
    for (const id of [...cards.keys()]) if (!ids.has(id)) closeCard(id);
    for (const card of list || []) {
      const current = cards.get(card.id);
      if (!current || JSON.stringify(current.card) !== JSON.stringify(card)) putCard(card);
    }
  }

  // ── Side panel: side cards, widgets, statuses ───────────────────────
  function panelCount() {
    return [...cards.values()].filter((entry) => entry.card.placement === 'side').length + widgets.size + statuses.size;
  }

  function updateToggle() {
    const count = panelCount();
    toggle.hidden = count === 0;
    badge.textContent = String(count);
    if (count === 0) panel.hidden = true;
  }

  function renderPanel() {
    updateToggle();
    const body = panel.querySelector('.ext-panel-body');
    body.replaceChildren();
    const side = [...cards.values()].filter((entry) => entry.card.placement === 'side');
    for (const entry of side) body.appendChild(entry.node);
    if (widgets.size > 0) {
      body.appendChild(el('h4', 'ext-panel-heading', t('extWidgets')));
      for (const [key, widget] of widgets) {
        const block = el('div', 'ext-widget');
        block.appendChild(el('div', 'ext-widget-key', key));
        block.appendChild(el('pre', 'ext-widget-lines', widget.lines.map(plain).join('\n')));
        body.appendChild(block);
      }
    }
    if (statuses.size > 0) {
      body.appendChild(el('h4', 'ext-panel-heading', t('extStatus')));
      const list = el('dl', 'ext-status-list');
      for (const [key, text] of statuses) { list.appendChild(el('dt', '', key)); list.appendChild(el('dd', '', plain(text))); }
      body.appendChild(list);
    }
    if (body.childElementCount === 0) body.appendChild(el('p', 'ext-panel-empty', t('extPanelEmpty')));
  }

  function widget(event) {
    const key = String(event.widgetKey || 'widget');
    if (Array.isArray(event.widgetLines) && event.widgetLines.length > 0) widgets.set(key, { lines: event.widgetLines.slice(0, 200), placement: event.widgetPlacement || 'aboveEditor' });
    else widgets.delete(key);
    void ready.then(renderPanel);
  }

  function status(event) {
    const key = String(event.statusKey || 'status');
    if (event.statusText) statuses.set(key, String(event.statusText));
    else statuses.delete(key);
    void ready.then(renderPanel);
  }

  panel.querySelector('.ext-panel-title').textContent = t('extPanel');
  toggle.title = t('extPanelOpen');
  toggle.setAttribute('aria-label', t('extPanelOpen'));
  toggle.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) { renderPanel(); panel.querySelector('.ext-panel-close').focus(); }
  });
  panel.querySelector('.ext-panel-close').addEventListener('click', () => { panel.hidden = true; toggle.setAttribute('aria-expanded', 'false'); toggle.focus(); });
  panel.addEventListener('keydown', (event) => { if (event.key === 'Escape') { panel.hidden = true; toggle.setAttribute('aria-expanded', 'false'); toggle.focus(); } });

  return {
    question,
    questionResolved,
    putCard,
    closeCard,
    syncCards,
    widget,
    status,
    /** After the conversation was redrawn: put the cards that live in it back at its end. */
    remount() {
      void ready.then(() => {
        for (const entry of questions.values()) if (!entry.node.isConnected) mount(entry.node);
        for (const entry of cards.values()) if (entry.card.placement !== 'side' && !entry.node.isConnected) mount(entry.node);
      });
    },
    hasConversationCards: () => questions.size > 0 || [...cards.values()].some((entry) => entry.card.placement !== 'side'),
  };
}
