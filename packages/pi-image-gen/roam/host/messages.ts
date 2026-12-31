import { en } from './locales/en.ts';
import { zhHans } from './locales/zh-Hans.ts';
import { studio } from './plugin.ts';

export const messages = studio.messages({ en, 'zh-Hans': zhHans });
