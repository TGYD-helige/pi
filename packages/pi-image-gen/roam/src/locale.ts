import { en } from './locales/en';
import { zhHans } from './locales/zh-Hans';

// Workspace IDs are opaque. Never include pane or locale flags in draft keys.
const [workspace, ...flags] = location.hash.slice(1).split('&');

export { workspace };
export const inPane = flags.includes('pane');
const params = new URLSearchParams(flags.join('&'));
const catalogs = { en, 'zh-Hans': zhHans };

function resolveLocale(value: string | null): keyof typeof catalogs {
  // Old links used a bare &en flag and otherwise opened in Chinese.
  if (value === null) return params.has('en') ? 'en' : 'zh-Hans';
  try {
    const locale = new Intl.Locale(value);
    if (locale.language === 'zh' && locale.maximize().script === 'Hans') return 'zh-Hans';
  } catch {
    // A malformed fragment should not prevent opening a saved draft.
  }
  return 'en';
}

const language = resolveLocale(params.get('locale'));
export const words = catalogs[language];
document.documentElement.lang = language;
