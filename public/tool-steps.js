// Fold the working steps of a turn.
//
// Between a question and its answer a model may think and call tools many
// times. Once the answer is there, those steps are folded into one line that
// says how many tool steps there were, which tools, and what the model calls
// behind them cost in total; opening it shows them as before. A turn with a
// single tool step is left alone.
//
// Loaded when a conversation first has enough tool steps to fold.

import { addStrings, t } from './i18n.js';

addStrings({
  en: {
    stepsSummary: "{n} tool steps",
    stepsCost: "total {cost}",
    stepsFailed: "{n} failed",
  },
  zh: {
    stepsSummary: "{n} 个工具步骤",
    stepsCost: "合计 {cost}",
    stepsFailed: "{n} 个失败",
  },
  ko: {
    stepsSummary: "도구 단계 {n}개",
    stepsCost: "합계 {cost}",
    stepsFailed: "{n}개 실패",
  },
  'zh-TW': {
    stepsSummary: "{n} 個工具步驟",
    stepsCost: "合計 {cost}",
    stepsFailed: "{n} 個失敗",
  },
});

const MIN_TOOL_STEPS = 2;

const isUser = (node) => node.classList.contains('message') && node.classList.contains('user');
const isAssistant = (node) => node.classList.contains('message') && node.classList.contains('assistant');
const isTool = (node) => node.classList.contains('tool-card');

/** An assistant bubble that says something to the reader (not only its reasoning). */
function hasAnswerText(node) {
  if (node.classList.contains('streaming') || node.querySelector('.message-content.streaming')) return true;
  const content = node.querySelector('.message-content');
  if (!content) return false;
  for (const child of content.childNodes) {
    if (child.nodeType === 1 && (child.classList.contains('thinking-block') || child.classList.contains('message-usage'))) continue;
    if ((child.textContent || '').trim()) return true;
  }
  return false;
}

export function formatCost(value) {
  if (!(value > 0)) return '';
  return `$${value >= 1 ? value.toFixed(2) : value >= 0.01 ? value.toFixed(3) : value.toFixed(4)}`;
}

function summaryText(run) {
  const tools = run.filter(isTool);
  const tally = new Map();
  let cost = 0;
  let failed = 0;
  for (const card of tools) {
    const name = (card.querySelector('.tool-name')?.textContent || 'tool').trim();
    tally.set(name, (tally.get(name) || 0) + 1);
    cost += Number(card.dataset.stepCost) || 0;
    if (card.classList.contains('error') || card.querySelector('.tool-status.error, .tool-card-status.error')) failed++;
  }
  const names = [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  if (tally.size > 4) names.push('…');
  return [t('stepsSummary', { n: tools.length }), names.join(' · '), failed > 0 ? t('stepsFailed', { n: failed }) : '', cost > 0 ? t('stepsCost', { cost: formatCost(cost) }) : ''].filter(Boolean);
}

function fillSummary(summary, run) {
  const parts = summaryText(run);
  summary.replaceChildren(...parts.map((part, index) => {
    const span = document.createElement('span');
    span.className = index === 0 ? 'tool-steps-count' : index === parts.length - 1 && /\$/.test(part) ? 'tool-steps-cost' : 'tool-steps-detail';
    span.textContent = part;
    return span;
  }));
}

// A plain wrapper with a button, not <details>: the steps inside have to be
// laid out exactly as they are in the message list.
function wrap(run, open) {
  const group = document.createElement('div');
  group.className = 'tool-steps';
  const summary = document.createElement('button');
  summary.type = 'button';
  summary.className = 'tool-steps-summary';
  const body = document.createElement('div');
  body.className = 'tool-steps-body';
  const set = (value) => {
    group.classList.toggle('open', value);
    body.hidden = !value;
    summary.setAttribute('aria-expanded', String(value));
  };
  summary.addEventListener('click', () => set(body.hidden));
  fillSummary(summary, run);
  group.append(summary, body);
  run[0].before(group);
  for (const node of run) body.appendChild(node);
  set(open);
  return group;
}

/** The summary of a group whose contents changed (a cost arrived, a tool finished). */
export function refreshGroup(group) {
  const summary = group.querySelector(':scope > .tool-steps-summary');
  const body = group.querySelector(':scope > .tool-steps-body');
  if (summary && body) fillSummary(summary, [...body.children]);
}

/**
 * Fold the finished turns among the children of `container`.
 * @param {HTMLElement} container the message list, or one page of history
 * @param {{ open?: boolean, working?: boolean }} [options] `working`: the last turn is still running and is left alone
 * @returns {number} how many groups were made
 */
export function groupToolSteps(container, { open = false, working = false } = {}) {
  const children = [...container.children];
  let made = 0;
  // Turns: from one user message to the next.
  const starts = [];
  children.forEach((node, index) => { if (isUser(node)) starts.push(index); });
  const bounds = starts.length > 0 && starts[0] === 0 ? starts : [-1, ...starts];
  for (let turn = 0; turn < bounds.length; turn++) {
    const from = bounds[turn] + 1;
    const to = turn + 1 < bounds.length ? bounds[turn + 1] : children.length;
    const last = turn + 1 === bounds.length;
    if (last && working) continue;
    // The answer closes the steps: the last assistant bubble with text.
    let answer = -1;
    for (let index = to - 1; index >= from; index--) {
      if (isAssistant(children[index]) && hasAnswerText(children[index])) { answer = index; break; }
      if (isTool(children[index])) break;   // tools after the last text: no answer yet (stopped, or cut off)
    }
    const end = answer >= 0 ? answer : to;
    let run = [];
    const flush = () => {
      if (run.filter(isTool).length >= MIN_TOOL_STEPS) { wrap(run, open); made++; }
      run = [];
    };
    for (let index = from; index < end; index++) {
      const node = children[index];
      if (isTool(node) || isAssistant(node)) run.push(node);
      else flush();
    }
    flush();
  }
  return made;
}

/** Undo: put every folded step back where it was. */
export function ungroupToolSteps(root) {
  for (const group of root.querySelectorAll('.tool-steps')) {
    const body = group.querySelector(':scope > .tool-steps-body');
    for (const node of body ? [...body.children] : []) group.before(node);
    group.remove();
  }
}
