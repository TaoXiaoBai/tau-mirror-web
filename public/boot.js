// Entry point of both pages. The strings of the language in use are there
// before the page's own code runs, so nothing is drawn in another language first.
import { localeReady } from './i18n.js';

const entry = document.querySelector('script[data-entry]')?.dataset.entry;
if (entry) localeReady.then(() => import(new URL(entry, import.meta.url).href));
