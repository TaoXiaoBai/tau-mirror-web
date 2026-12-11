/**
 * Optional system notifications for a tab the user is not looking at
 * (opt-in; the browser requires HTTPS or localhost). The unread counter in
 * the tab title is handled by the main app and works everywhere.
 */

const STORAGE_KEY = 'tau-notify';
const supported = typeof window !== 'undefined' && 'Notification' in window && window.isSecureContext;

export function notificationsSupported() {
  return supported;
}

export function notificationsEnabled() {
  return supported && localStorage.getItem(STORAGE_KEY) === '1' && Notification.permission === 'granted';
}

/** Turn notifications on or off. Returns the resulting state. */
export async function setNotificationsEnabled(enabled) {
  if (!enabled) {
    localStorage.setItem(STORAGE_KEY, '0');
    return false;
  }
  if (!supported) return false;
  let permission = Notification.permission;
  if (permission === 'default') {
    try { permission = await Notification.requestPermission(); } catch { permission = 'denied'; }
  }
  const granted = permission === 'granted';
  localStorage.setItem(STORAGE_KEY, granted ? '1' : '0');
  return granted;
}

/**
 * Tell the user something needs their attention. Does nothing while the tab
 * is visible and focused.
 */
const KINDS_KEY = 'tau-notify-kinds';
export const NOTIFY_KINDS = ['finished', 'question', 'error'];

/** Which occasions notify. All of them unless switched off one by one. */
export function notifyKinds() {
  const kinds = { finished: true, question: true, error: true };
  try {
    const stored = JSON.parse(localStorage.getItem(KINDS_KEY) || '{}');
    for (const kind of NOTIFY_KINDS) if (stored[kind] === false) kinds[kind] = false;
  } catch { /* unreadable: keep everything on */ }
  return kinds;
}

export function setNotifyKind(kind, enabled) {
  if (!NOTIFY_KINDS.includes(kind)) return;
  const kinds = notifyKinds();
  kinds[kind] = !!enabled;
  try { localStorage.setItem(KINDS_KEY, JSON.stringify(kinds)); } catch { /* private mode */ }
}

export function announce({ title, body = '', tag = 'tau', kind = '' }) {
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  if (!notificationsEnabled()) return;
  if (kind && notifyKinds()[kind] === false) return;
  try {
    const notification = new Notification(title, { body: body.slice(0, 180), tag, icon: 'icons/tau-192.png' });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch { /* notifications can be blocked at any time */ }
}
