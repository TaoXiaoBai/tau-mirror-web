// Styles for the parts of the page that load on first use (file viewer,
// account and package settings). Kept out of the first download; fetched with
// the first of those parts and shared by all of them.

let ready = null;

/** Resolves once the stylesheet is applied (or could not be loaded: unstyled beats absent). */
export function paneStylesReady() {
  if (ready) return ready;
  ready = new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'panes.css';
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener('error', () => resolve(), { once: true });
    document.head.appendChild(link);
  });
  return ready;
}
