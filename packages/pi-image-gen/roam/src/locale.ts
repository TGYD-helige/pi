// The first fragment field belongs to the workspace. Flags never enter storage keys.
const [workspace, ...flags] = location.hash.slice(1).split('&');

export { workspace };
export const inPane = flags.includes('pane');
const english = flags.includes('en');
document.documentElement.lang = english ? 'en' : 'zh-CN';
export const tr = (zh: string, en: string) => (english ? en : zh);
