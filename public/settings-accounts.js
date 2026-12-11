// Settings → Accounts and models: sign in to model providers (subscription
// sign-in or an API key), sign out, and test models. Loaded on first use.

import { addStrings, t } from './i18n.js';
import { paneStylesReady } from './pane-style.js';

addStrings({
  en: {
    acctIntro: "Sign in to a model provider with your subscription or an API key. Credentials are stored by Pi, in the same place its terminal interface uses.",
    acctSearch: "Search providers",
    acctOnlyConfigured: "Only ones in use",
    acctUnsupported: "This version of Pi does not let the page manage sign-in. Use /login in Pi itself.",
    acctNoMatch: "No provider matches.",
    acctNotConfigured: "Not set up",
    acctSourceSignedIn: "Signed in",
    acctSourceKey: "API key saved",
    acctSourceEnv: "From the environment",
    acctSourceFile: "From models.json",
    acctSourceRuntime: "Set for this run",
    acctSourceOther: "Set up",
    acctModels: "{n} models",
    acctSignIn: "Sign in: {name}",
    acctSetKey: "Set API key",
    acctChangeKey: "Change API key",
    acctSignOut: "Sign out",
    acctRemoveKey: "Remove key",
    acctShowModels: "Models",
    acctSigningIn: "Signing in to {name}",
    acctOpenSignInPage: "Open the sign-in page",
    acctOpenDevicePage: "Open the page to enter the code",
    acctDeviceCode: "Your code:",
    acctCallbackHint: "If the page you end up on does not load (for example because this browser is not on the computer running Pi), copy its full address from the address bar and paste it below.",
    acctContinue: "Continue",
    acctWaiting: "Waiting for the provider…",
    acctSignInFailed: "Sign-in failed",
    acctCancelled: "Sign-in was cancelled.",
    acctSignedIn: "Signed in to {name}",
    acctSignedOut: "Removed the credentials for {name}",
    acctContext: "{n} context",
    acctReasoning: "reasoning",
    acctNotChat: "not a chat model",
    acctImages: "images",
    acctInUse: "in use",
    acctTest: "Test",
    acctTesting: "Testing…",
    acctTestOk: "Answered in {ms} ms",
    acctTestFailed: "No answer",
    acctUse: "Use",
  },
  zh: {
    acctIntro: "用订阅账号或 API Key 登录模型供应商。凭据由 Pi 保存，和它在终端里用的是同一份。",
    acctSearch: "搜索供应商",
    acctOnlyConfigured: "只看在用的",
    acctUnsupported: "这个版本的 Pi 不支持在网页里管理登录，请在 Pi 里用 /login。",
    acctNoMatch: "没有匹配的供应商。",
    acctNotConfigured: "未配置",
    acctSourceSignedIn: "已登录",
    acctSourceKey: "已保存 API Key",
    acctSourceEnv: "来自环境变量",
    acctSourceFile: "来自 models.json",
    acctSourceRuntime: "本次运行临时设置",
    acctSourceOther: "已配置",
    acctModels: "{n} 个模型",
    acctSignIn: "登录：{name}",
    acctSetKey: "设置 API Key",
    acctChangeKey: "更换 API Key",
    acctSignOut: "退出登录",
    acctRemoveKey: "移除 Key",
    acctShowModels: "模型",
    acctSigningIn: "正在登录 {name}",
    acctOpenSignInPage: "打开登录页面",
    acctOpenDevicePage: "打开输入验证码的页面",
    acctDeviceCode: "你的验证码：",
    acctCallbackHint: "如果登录后跳转的页面打不开（比如这个浏览器不在运行 Pi 的那台电脑上），把地址栏里的完整地址复制下来，粘贴到下面。",
    acctContinue: "继续",
    acctWaiting: "等待供应商响应…",
    acctSignInFailed: "登录失败",
    acctCancelled: "登录已取消。",
    acctSignedIn: "已登录 {name}",
    acctSignedOut: "已移除 {name} 的凭据",
    acctContext: "上下文 {n}",
    acctReasoning: "推理",
    acctNotChat: "非对话模型",
    acctImages: "图片",
    acctInUse: "使用中",
    acctTest: "测试",
    acctTesting: "测试中…",
    acctTestOk: "{ms} 毫秒内有回复",
    acctTestFailed: "没有回复",
    acctUse: "使用",
  },
  ko: {
    acctIntro: "구독 또는 API 키로 모델 제공업체에 로그인합니다. 자격 증명은 Pi가 터미널 인터페이스와 같은 위치에 저장합니다.",
    acctSearch: "제공업체 검색",
    acctOnlyConfigured: "사용 중인 것만",
    acctUnsupported: "이 버전의 Pi에서는 페이지에서 로그인을 관리할 수 없습니다. Pi에서 /login을 사용하세요.",
    acctNoMatch: "일치하는 제공업체가 없습니다.",
    acctNotConfigured: "설정 안 됨",
    acctSourceSignedIn: "로그인됨",
    acctSourceKey: "API 키 저장됨",
    acctSourceEnv: "환경 변수에서 가져옴",
    acctSourceFile: "models.json에서 가져옴",
    acctSourceRuntime: "이번 실행에만 설정됨",
    acctSourceOther: "설정됨",
    acctModels: "모델 {n}개",
    acctSignIn: "로그인: {name}",
    acctSetKey: "API 키 설정",
    acctChangeKey: "API 키 변경",
    acctSignOut: "로그아웃",
    acctRemoveKey: "키 제거",
    acctShowModels: "모델",
    acctSigningIn: "{name}에 로그인하는 중",
    acctOpenSignInPage: "로그인 페이지 열기",
    acctOpenDevicePage: "코드 입력 페이지 열기",
    acctDeviceCode: "내 코드:",
    acctCallbackHint: "마지막에 이동한 페이지가 열리지 않으면(예: 이 브라우저가 Pi를 실행하는 컴퓨터에 있지 않은 경우) 주소 표시줄의 전체 주소를 복사해 아래에 붙여 넣으세요.",
    acctContinue: "계속",
    acctWaiting: "제공업체를 기다리는 중…",
    acctSignInFailed: "로그인에 실패했습니다",
    acctCancelled: "로그인이 취소되었습니다.",
    acctSignedIn: "{name}에 로그인했습니다",
    acctSignedOut: "{name}의 자격 증명을 제거했습니다",
    acctContext: "컨텍스트 {n}",
    acctReasoning: "추론",
    acctNotChat: "채팅 모델 아님",
    acctImages: "이미지",
    acctInUse: "사용 중",
    acctTest: "테스트",
    acctTesting: "테스트 중…",
    acctTestOk: "{ms} ms 만에 응답",
    acctTestFailed: "응답 없음",
    acctUse: "사용",
  },
  'zh-TW': {
    acctIntro: "用訂閱帳號或 API Key 登入模型供應商。憑證由 Pi 儲存，和它在終端機裡用的是同一份。",
    acctSearch: "搜尋供應商",
    acctOnlyConfigured: "只看在用的",
    acctUnsupported: "這個版本的 Pi 不支援在網頁裡管理登入，請在 Pi 裡用 /login。",
    acctNoMatch: "沒有匹配的供應商。",
    acctNotConfigured: "未設定",
    acctSourceSignedIn: "已登入",
    acctSourceKey: "已儲存 API Key",
    acctSourceEnv: "來自環境變數",
    acctSourceFile: "來自 models.json",
    acctSourceRuntime: "本次執行臨時設定",
    acctSourceOther: "已設定",
    acctModels: "{n} 個模型",
    acctSignIn: "登入：{name}",
    acctSetKey: "設定 API Key",
    acctChangeKey: "更換 API Key",
    acctSignOut: "登出",
    acctRemoveKey: "移除 Key",
    acctShowModels: "模型",
    acctSigningIn: "正在登入 {name}",
    acctOpenSignInPage: "開啟登入頁面",
    acctOpenDevicePage: "開啟輸入驗證碼的頁面",
    acctDeviceCode: "你的驗證碼：",
    acctCallbackHint: "如果登入後跳轉的頁面打不開（比如這個瀏覽器不在執行 Pi 的那台電腦上），把位址列裡的完整位址複製下來，貼上到下面。",
    acctContinue: "繼續",
    acctWaiting: "等待供應商回應…",
    acctSignInFailed: "登入失敗",
    acctCancelled: "登入已取消。",
    acctSignedIn: "已登入 {name}",
    acctSignedOut: "已移除 {name} 的憑證",
    acctContext: "上下文 {n}",
    acctReasoning: "推理",
    acctNotChat: "非對話模型",
    acctImages: "圖片",
    acctInUse: "使用中",
    acctTest: "測試",
    acctTesting: "測試中…",
    acctTestOk: "{ms} 毫秒內有回覆",
    acctTestFailed: "沒有回覆",
    acctUse: "使用",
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

async function request(method, url, body) {
  const res = await fetch(url, { method, cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

// Only web addresses become links; anything else a provider sends is text.
const safeHttpUrl = (value) => { try { const url = new URL(String(value)); return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null; } catch { return null; } };

/**
 * @param {HTMLElement} host
 * @param {{ notify: (message: string, kind?: string) => void, onAccountsChanged: () => void, useModel: (provider: string, model: string) => Promise<boolean> }} options
 */
export function mountAccounts(host, { notify, onAccountsChanged, useModel }) {
  let data = null;
  let filter = '';
  let onlyConfigured = false;
  const open = new Map();       // provider id → { login?: session, models?: [...] }
  const timers = new Map();

  const intro = el('p', 'acct-intro', t('acctIntro'));
  const tools = el('div', 'acct-tools');
  const search = el('input', 'settings-input acct-search');
  search.type = 'search';
  search.placeholder = t('acctSearch');
  search.setAttribute('aria-label', t('acctSearch'));
  search.addEventListener('input', () => { filter = search.value.trim().toLowerCase(); renderList(); });
  const onlyLabel = el('label', 'acct-only');
  const only = el('input');
  only.type = 'checkbox';
  only.addEventListener('change', () => { onlyConfigured = only.checked; renderList(); });
  onlyLabel.append(only, document.createTextNode(` ${t('acctOnlyConfigured')}`));
  tools.append(search, onlyLabel);
  const list = el('div', 'acct-list');
  void paneStylesReady().then(() => host.replaceChildren(intro, tools, list));

  const sourceText = (provider) => {
    if (!provider.configured) return t('acctNotConfigured');
    const key = { stored: provider.stored === 'oauth' ? 'acctSourceSignedIn' : 'acctSourceKey', environment: 'acctSourceEnv', models_json_key: 'acctSourceFile', models_json_command: 'acctSourceFile', runtime: 'acctSourceRuntime', fallback: 'acctSourceOther' }[provider.source] || 'acctSourceOther';
    return t(key);
  };

  function renderList() {
    list.replaceChildren();
    if (!data?.supported) { list.appendChild(el('p', 'acct-empty', t('acctUnsupported'))); return; }
    const shown = data.providers.filter((provider) => (!onlyConfigured || provider.configured) && (!filter || `${provider.name} ${provider.id}`.toLowerCase().includes(filter)));
    if (shown.length === 0) { list.appendChild(el('p', 'acct-empty', t('acctNoMatch'))); return; }
    for (const provider of shown) list.appendChild(renderProvider(provider));
  }

  function renderProvider(provider) {
    const row = el('section', `acct-row${provider.configured ? ' configured' : ''}`);
    row.dataset.provider = provider.id;
    const head = el('div', 'acct-head');
    const title = el('div', 'acct-title');
    title.appendChild(el('span', 'acct-name', provider.name));
    if (provider.name !== provider.id) title.appendChild(el('span', 'acct-id', provider.id));
    const status = el('div', 'acct-status');
    status.appendChild(el('span', `acct-badge${provider.configured ? ' on' : ''}`, sourceText(provider)));
    status.appendChild(el('span', 'acct-count', t('acctModels', { n: provider.models })));
    head.append(title, status);
    row.appendChild(head);

    const actions = el('div', 'acct-actions');
    if (provider.oauth) actions.appendChild(button(provider.oauth.loginLabel || t('acctSignIn', { name: provider.oauth.name }), 'acct-btn primary', () => startLogin(provider, 'oauth')));
    if (provider.apiKey?.canSet) actions.appendChild(button(provider.stored === 'api_key' ? t('acctChangeKey') : t('acctSetKey'), 'acct-btn', () => startLogin(provider, 'api_key')));
    if (provider.stored) actions.appendChild(button(provider.stored === 'oauth' ? t('acctSignOut') : t('acctRemoveKey'), 'acct-btn', () => signOut(provider)));
    if (provider.models > 0) actions.appendChild(button(t('acctShowModels'), 'acct-btn', () => toggleModels(provider)));
    row.appendChild(actions);

    const state = open.get(provider.id);
    if (state?.login) row.appendChild(renderLogin(provider, state.login));
    if (state?.models) row.appendChild(renderModels(provider, state.models));
    return row;
  }

  // ── Sign-in ─────────────────────────────────────────────────────────
  function renderLogin(provider, session) {
    const box = el('div', 'acct-login');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', t('acctSigningIn', { name: provider.name }));
    for (const event of session.events || []) {
      if (event.type === 'auth_url') {
        const url = safeHttpUrl(event.url);
        if (url) {
          const link = el('a', 'acct-btn primary', t('acctOpenSignInPage'));
          link.href = url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          box.appendChild(link);
        }
        if (event.instructions) box.appendChild(el('p', 'acct-note', event.instructions));
      } else if (event.type === 'device_code') {
        const line = el('p', 'acct-device');
        line.appendChild(document.createTextNode(`${t('acctDeviceCode')} `));
        line.appendChild(el('code', 'acct-code', event.userCode));
        line.appendChild(button(t('copy'), 'acct-btn small', async () => { try { await navigator.clipboard.writeText(event.userCode); notify(t('copied'), 'success'); } catch { /* clipboard unavailable */ } }));
        box.appendChild(line);
        const url = safeHttpUrl(event.verificationUri);
        if (url) {
          const link = el('a', 'acct-btn primary', t('acctOpenDevicePage'));
          link.href = url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          box.appendChild(link);
        }
      } else if (event.type === 'info' || event.type === 'progress') {
        box.appendChild(el('p', event.type === 'progress' ? 'acct-progress' : 'acct-note', event.message));
        for (const item of event.links || []) {
          const url = safeHttpUrl(item.url);
          if (!url) continue;
          const link = el('a', 'acct-link', item.label || url);
          link.href = url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          box.appendChild(link);
        }
      }
    }

    const prompt = session.prompt;
    // A provider that finishes on a page of this computer cannot reach it when
    // the browser is elsewhere; the address it lands on can be pasted instead.
    if (session.state === 'running' && prompt?.type === 'manual_code' && (session.events || []).some((event) => event.type === 'auth_url')) {
      box.appendChild(el('p', 'acct-note', t('acctCallbackHint')));
    }
    if (session.state === 'running' && prompt) {
      const form = el('form', 'acct-prompt');
      form.appendChild(el('label', 'acct-prompt-text', prompt.message));
      const answer = async (value) => {
        try {
          open.get(provider.id).login = await request('POST', `/api/providers/login/${session.id}/answer`, { promptId: prompt.id, value });
          renderList();
        } catch (error) { notify(error.message, 'error'); }
      };
      if (prompt.type === 'select') {
        const choices = el('div', 'acct-choices');
        for (const option of prompt.options || []) {
          const choice = button(option.label, 'acct-btn', () => answer(option.id));
          if (option.description) choice.title = option.description;
          choices.appendChild(choice);
        }
        form.appendChild(choices);
      } else {
        const input = el('input', 'settings-input acct-answer');
        input.type = prompt.type === 'secret' ? 'password' : 'text';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.placeholder = prompt.placeholder || '';
        input.setAttribute('aria-label', prompt.message);
        // Keep what was typed while the sign-in status is refreshed.
        input.value = open.get(provider.id).draft || '';
        input.addEventListener('input', () => { open.get(provider.id).draft = input.value; });
        const submit = el('button', 'acct-btn primary', t('acctContinue'));
        submit.type = 'submit';
        form.append(input, submit);
        form.addEventListener('submit', (event) => { event.preventDefault(); open.get(provider.id).draft = ''; void answer(input.value); });
        if (open.get(provider.id).focus !== prompt.id) { open.get(provider.id).focus = prompt.id; queueMicrotask(() => input.focus()); }
      }
      box.appendChild(form);
    } else if (session.state === 'running') {
      box.appendChild(el('p', 'acct-progress', t('acctWaiting')));
    }
    if (session.state === 'error') box.appendChild(el('p', 'acct-error', `${t('acctSignInFailed')}: ${session.error || ''}`));
    if (session.state === 'cancelled') box.appendChild(el('p', 'acct-note', t('acctCancelled')));
    box.appendChild(button(session.state === 'running' ? t('cancel') : t('close'), 'acct-btn', () => stopLogin(provider, session)));
    return box;
  }

  async function startLogin(provider, type) {
    try {
      const session = await request('POST', '/api/providers/login', { provider: provider.id, type });
      open.set(provider.id, { ...(open.get(provider.id) || {}), login: session, draft: '', focus: null });
      renderList();
      poll(provider, session.id);
    } catch (error) {
      notify(`${t('acctSignInFailed')}: ${error.message}`, 'error');
    }
  }

  function poll(provider, sessionId) {
    clearInterval(timers.get(provider.id));
    timers.set(provider.id, setInterval(async () => {
      const state = open.get(provider.id);
      if (!state?.login || state.login.id !== sessionId) { clearInterval(timers.get(provider.id)); return; }
      try {
        const next = await request('GET', `/api/providers/login/${sessionId}`);
        const changed = JSON.stringify(next) !== JSON.stringify(state.login);
        state.login = next;
        if (next.state !== 'running') {
          clearInterval(timers.get(provider.id));
          if (next.state === 'done') {
            delete state.login;
            notify(t('acctSignedIn', { name: provider.name }), 'success');
            await load();
            onAccountsChanged();
            return;
          }
        }
        if (changed) renderList();
      } catch { /* the instance may be restarting; try again */ }
    }, 900));
  }

  async function stopLogin(provider, session) {
    clearInterval(timers.get(provider.id));
    if (session.state === 'running') { try { await request('POST', `/api/providers/login/${session.id}/cancel`); } catch { /* already gone */ } }
    const state = open.get(provider.id);
    if (state) delete state.login;
    renderList();
  }

  async function signOut(provider) {
    try {
      await request('POST', '/api/providers/logout', { provider: provider.id });
      notify(t('acctSignedOut', { name: provider.name }), 'success');
      await load();
      onAccountsChanged();
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  // ── Models ──────────────────────────────────────────────────────────
  async function toggleModels(provider) {
    const state = open.get(provider.id) || {};
    if (state.models) { delete state.models; open.set(provider.id, state); renderList(); return; }
    try {
      const result = await request('GET', `/api/providers/models?provider=${encodeURIComponent(provider.id)}`);
      state.models = result.models.map((model) => ({ ...model, test: null }));
      open.set(provider.id, state);
      renderList();
    } catch (error) { notify(error.message, 'error'); }
  }

  function renderModels(provider, models) {
    const box = el('ul', 'acct-models');
    for (const model of models) {
      const item = el('li', 'acct-model');
      const name = el('div', 'acct-model-name');
      name.appendChild(el('span', '', model.name));
      const facts = [model.contextWindow ? t('acctContext', { n: model.contextWindow >= 1000 ? `${Math.round(model.contextWindow / 1000)}k` : model.contextWindow }) : '', model.chat ? '' : t('acctNotChat'), model.reasoning ? t('acctReasoning') : '', model.images ? t('acctImages') : '', model.current ? t('acctInUse') : ''].filter(Boolean).join(' · ');
      if (facts) name.appendChild(el('span', 'acct-model-facts', facts));
      item.appendChild(name);
      const result = el('span', 'acct-test-result');
      if (model.test === 'running') result.textContent = t('acctTesting');
      else if (model.test?.ok) { result.textContent = t('acctTestOk', { ms: model.test.ms }); result.classList.add('ok'); }
      else if (model.test) { result.textContent = model.test.error || t('acctTestFailed'); result.classList.add('bad'); result.title = model.test.error || ''; }
      item.appendChild(result);
      const controls = el('div', 'acct-model-actions');
      const test = button(t('acctTest'), 'acct-btn small', async () => {
        model.test = 'running';
        renderList();
        try { model.test = await request('POST', '/api/models/test', { provider: provider.id, model: model.id }); }
        catch (error) { model.test = { ok: false, error: error.message }; }
        renderList();
      });
      test.disabled = model.test === 'running';
      if (model.chat) controls.appendChild(test);
      if (model.chat && provider.configured && !model.current) {
        controls.appendChild(button(t('acctUse'), 'acct-btn small', async () => {
          if (await useModel(provider.id, model.id)) { for (const other of models) other.current = other === model; renderList(); }
        }));
      }
      item.appendChild(controls);
      box.appendChild(item);
    }
    return box;
  }

  async function load() {
    await paneStylesReady();
    try {
      data = await request('GET', '/api/providers/accounts');
    } catch (error) {
      data = { supported: false, providers: [] };
      notify(error.message, 'error');
    }
    renderList();
  }

  void load();
  return { refresh: load, destroy() { for (const timer of timers.values()) clearInterval(timer); } };
}
