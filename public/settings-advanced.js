// Settings → Sending and network: what happens to a message sent while Pi is
// answering, how Pi delivers queued messages, and the network proxy.
// Loaded on first use.

import { addStrings, t } from './i18n.js';
import { paneStylesReady } from './pane-style.js';

addStrings({
  en: {
    advBusyTitle: "While Pi is answering",
    advBusyLabel: "A message I send then",
    advBusyQueue: "waits here and is sent when the answer is done",
    advBusySteer: "steers the current turn (Pi reads it before its next step)",
    advBusyFollowUp: "follows the current turn (Pi takes it up when the turn ends)",
    advBusyHint: "\"Waits here\" keeps the message in this browser tab, where it can still be removed. The other two hand it to Pi at once.",
    advQueueTitle: "How Pi delivers queued messages",
    advSteeringMode: "Steering messages",
    advFollowUpMode: "Follow-up messages",
    advOneAtATime: "one at a time",
    advAll: "all at once",
    advQueueHint: "These are Pi's own settings (steeringMode, followUpMode), shared with the terminal. A running session uses them after Pi reloads.",
    advReload: "Reload now",
    advNeedsReload: "Saved. A running session uses this after Pi reloads.",
    advProxyTitle: "Network proxy",
    advProxyLabel: "Proxy address",
    advProxyHint: "Used by Pi for its requests to model providers (Pi's httpProxy setting). Leave empty for none. It is read when Pi starts: restart Pi, or start a new session under tau serve, for a change to take effect.",
    advProxyEnv: "The environment of this Pi process already sets a proxy: {value}",
    advSave: "Save",
    advSaved: "Saved",
    advProxySaved: "Saved. Pi uses it the next time it starts.",
    advProxyBad: "Write it as http://host:port (http and https proxies are supported)",
    advProxyMasked: "Type the password again to change an address that has one",
    advUnsupported: "This version of Pi does not let the page change these settings.",
  },
  zh: {
    advBusyTitle: "Pi 正在回答时",
    advBusyLabel: "这时我发出的消息",
    advBusyQueue: "先留在这里，等回答结束再发送",
    advBusySteer: "引导当前这一轮（Pi 在下一步之前读到它）",
    advBusyFollowUp: "跟进当前这一轮（这一轮结束后 Pi 接着处理）",
    advBusyHint: "“先留在这里”是把消息留在这个浏览器标签页里，发出前还能移除。另外两种会立刻交给 Pi。",
    advQueueTitle: "Pi 怎样投递排队的消息",
    advSteeringMode: "引导消息",
    advFollowUpMode: "跟进消息",
    advOneAtATime: "一次一条",
    advAll: "一次全部",
    advQueueHint: "这是 Pi 自己的设置（steeringMode、followUpMode），和终端共用。正在运行的会话要等 Pi 重新加载后才用上。",
    advReload: "立即重新加载",
    advNeedsReload: "已保存。正在运行的会话要等 Pi 重新加载后才用上。",
    advProxyTitle: "网络代理",
    advProxyLabel: "代理地址",
    advProxyHint: "Pi 访问模型供应商时使用（Pi 的 httpProxy 设置）。留空表示不用。它在 Pi 启动时读取：改完要重启 Pi，或者在 tau serve 下新开一个会话，才会生效。",
    advProxyEnv: "这个 Pi 进程的环境变量里已经设置了代理：{value}",
    advSave: "保存",
    advSaved: "已保存",
    advProxySaved: "已保存。Pi 下次启动时使用。",
    advProxyBad: "请写成 http://主机:端口（支持 http 和 https 代理）",
    advProxyMasked: "地址里带密码时，修改需要重新输入密码",
    advUnsupported: "这个版本的 Pi 不支持在网页里修改这些设置。",
  },
  ko: {
    advBusyTitle: "Pi가 답변하는 동안",
    advBusyLabel: "그때 내가 보낸 메시지는",
    advBusyQueue: "여기서 기다렸다가 답변이 끝나면 보냅니다",
    advBusySteer: "현재 턴에 개입합니다 (Pi가 다음 단계 전에 읽습니다)",
    advBusyFollowUp: "현재 턴 뒤에 이어집니다 (턴이 끝나면 Pi가 처리합니다)",
    advBusyHint: "“여기서 기다렸다가”는 메시지를 이 브라우저 탭에 보관하므로 그동안 제거할 수 있습니다. 나머지 둘은 메시지를 바로 Pi에 넘깁니다.",
    advQueueTitle: "Pi가 대기 중인 메시지를 전달하는 방식",
    advSteeringMode: "개입 메시지",
    advFollowUpMode: "후속 메시지",
    advOneAtATime: "한 번에 하나씩",
    advAll: "한꺼번에",
    advQueueHint: "터미널과 함께 쓰는 Pi 자체 설정(steeringMode, followUpMode)입니다. 실행 중인 세션에는 Pi를 다시 불러온 뒤에 적용됩니다.",
    advReload: "지금 다시 불러오기",
    advNeedsReload: "저장했습니다. 실행 중인 세션에는 Pi를 다시 불러온 뒤에 적용됩니다.",
    advProxyTitle: "네트워크 프록시",
    advProxyLabel: "프록시 주소",
    advProxyHint: "Pi가 모델 제공업체에 요청할 때 사용합니다(Pi의 httpProxy 설정). 사용하지 않으려면 비워 두세요. Pi가 시작할 때 읽으므로, 변경 사항을 적용하려면 Pi를 다시 시작하거나 tau serve에서 새 세션을 시작하세요.",
    advProxyEnv: "이 Pi 프로세스의 환경에 이미 프록시가 설정되어 있습니다: {value}",
    advSave: "저장",
    advSaved: "저장했습니다",
    advProxySaved: "저장했습니다. Pi가 다음에 시작할 때부터 사용합니다.",
    advProxyBad: "http://host:port 형식으로 입력하세요 (http 및 https 프록시를 지원합니다)",
    advProxyMasked: "비밀번호가 있는 주소를 바꾸려면 비밀번호를 다시 입력하세요",
    advUnsupported: "이 버전의 Pi에서는 페이지에서 이 설정을 바꿀 수 없습니다.",
  },
  'zh-TW': {
    advBusyTitle: "Pi 正在回答時",
    advBusyLabel: "這時我發出的訊息",
    advBusyQueue: "先留在這裡，等回答結束再傳送",
    advBusySteer: "引導目前這一輪（Pi 在下一步之前讀到它）",
    advBusyFollowUp: "跟進目前這一輪（這一輪結束後 Pi 接著處理）",
    advBusyHint: "「先留在這裡」是把訊息留在這個瀏覽器分頁裡，發出前還能移除。另外兩種會立刻交給 Pi。",
    advQueueTitle: "Pi 怎樣投遞排隊的訊息",
    advSteeringMode: "引導訊息",
    advFollowUpMode: "跟進訊息",
    advOneAtATime: "一次一條",
    advAll: "一次全部",
    advQueueHint: "這是 Pi 自己的設定（steeringMode、followUpMode），和終端機共用。正在執行的工作階段要等 Pi 重新載入後才用上。",
    advReload: "立即重新載入",
    advNeedsReload: "已儲存。正在執行的工作階段要等 Pi 重新載入後才用上。",
    advProxyTitle: "網路代理",
    advProxyLabel: "代理位址",
    advProxyHint: "Pi 存取模型供應商時使用（Pi 的 httpProxy 設定）。留空表示不用。它在 Pi 啟動時讀取：改完要重新啟動 Pi，或者在 tau serve 下新開一個工作階段，才會生效。",
    advProxyEnv: "這個 Pi 程序的環境變數裡已經設定了代理：{value}",
    advSave: "儲存",
    advSaved: "已儲存",
    advProxySaved: "已儲存。Pi 下次啟動時使用。",
    advProxyBad: "請寫成 http://主機:埠（支援 http 和 https 代理）",
    advProxyMasked: "位址裡帶密碼時，修改需要重新輸入密碼",
    advUnsupported: "這個版本的 Pi 不支援在網頁裡修改這些設定。",
  },
});

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

async function request(method, body) {
  const res = await fetch('/api/settings/pi', { method, cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { code: data?.code });
  return data;
}

const BUSY_KEY = 'tau-busy-send';
const busyMode = () => { try { const value = localStorage.getItem(BUSY_KEY); return value === 'steer' || value === 'followUp' ? value : 'queue'; } catch { return 'queue'; } };

/**
 * @param {HTMLElement} host
 * @param {{ notify: (message: string, kind?: string) => void, reload: () => Promise<boolean> }} options
 */
export function mountAdvanced(host, { notify, reload }) {
  let data = null;

  const select = (labelText, options, value, onChange) => {
    const row = el('label', 'adv-row');
    row.appendChild(el('span', 'adv-label', labelText));
    const control = el('select', 'settings-input adv-select');
    for (const [optionValue, optionLabel] of options) {
      const option = el('option', '', optionLabel);
      option.value = optionValue;
      control.appendChild(option);
    }
    control.value = value;
    control.addEventListener('change', () => onChange(control.value, control));
    row.appendChild(control);
    return row;
  };

  function render() {
    host.replaceChildren();

    // What this page does with a message sent mid-answer: kept in the browser.
    const busy = el('section', 'adv-section');
    busy.appendChild(el('h4', 'pkg-title', t('advBusyTitle')));
    busy.appendChild(select(t('advBusyLabel'), [['queue', t('advBusyQueue')], ['steer', t('advBusySteer')], ['followUp', t('advBusyFollowUp')]], busyMode(), (value) => {
      try { localStorage.setItem(BUSY_KEY, value); } catch { /* private mode */ }
      notify(t('advSaved'), 'success');
    }));
    busy.appendChild(el('p', 'pkg-hint', t('advBusyHint')));
    host.appendChild(busy);

    if (!data?.supported) {
      host.appendChild(el('p', 'acct-empty', t('advUnsupported')));
      return;
    }

    const queue = el('section', 'adv-section');
    queue.appendChild(el('h4', 'pkg-title', t('advQueueTitle')));
    const modes = [['one-at-a-time', t('advOneAtATime')], ['all', t('advAll')]];
    const saveMode = (key) => async (value, control) => {
      control.disabled = true;
      try {
        data = await request('POST', { [key]: value });
        notify(t('advNeedsReload'), 'success');
      } catch (error) {
        notify(error.message, 'error');
      }
      render();
    };
    queue.appendChild(select(t('advSteeringMode'), modes, data.steeringMode, saveMode('steeringMode')));
    queue.appendChild(select(t('advFollowUpMode'), modes, data.followUpMode, saveMode('followUpMode')));
    queue.appendChild(el('p', 'pkg-hint', t('advQueueHint')));
    if (data.needsReload) {
      const again = el('button', 'acct-btn small', t('advReload'));
      again.type = 'button';
      again.addEventListener('click', async () => {
        again.disabled = true;
        if (await reload()) { data.needsReload = false; setTimeout(() => void load(), 1500); }
        render();
      });
      queue.appendChild(again);
    }
    host.appendChild(queue);

    const proxy = el('section', 'adv-section');
    proxy.appendChild(el('h4', 'pkg-title', t('advProxyTitle')));
    const form = el('form', 'pkg-install');
    const input = el('input', 'settings-input pkg-source');
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = 'http://127.0.0.1:7890';
    input.setAttribute('aria-label', t('advProxyLabel'));
    input.value = data.httpProxy || '';
    const save = el('button', 'acct-btn primary', t('advSave'));
    save.type = 'submit';
    form.append(input, save);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        data = await request('POST', { httpProxy: input.value });
        notify(data.restartNeeded ? t('advProxySaved') : t('advSaved'), 'success');
        render();
      } catch (error) {
        save.disabled = false;
        notify(error.code === 'masked' ? t('advProxyMasked') : error.code ? t('advProxyBad') : error.message, 'error');
        input.focus();
      }
    });
    proxy.appendChild(form);
    proxy.appendChild(el('p', 'pkg-hint', t('advProxyHint')));
    if (data.envProxy && !data.httpProxy) proxy.appendChild(el('p', 'pkg-hint', t('advProxyEnv', { value: data.envProxy })));
    host.appendChild(proxy);
  }

  async function load() {
    await paneStylesReady();
    try { data = await request('GET'); }
    catch (error) { data = { supported: false }; notify(error.message, 'error'); }
    render();
  }

  void load();
  return { refresh: load, destroy() {} };
}
