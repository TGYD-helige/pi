import { videoStudioPlugin } from './plugin.ts';

export const messages = videoStudioPlugin.messages({
  en: {
    title: 'Video Studio',
    loading: 'Starting Pi Video Studio…',
    ownerOnly: 'Only the Pi Roam owner can open Video Studio.',
  },
  'zh-Hans': {
    title: '视频工作流',
    loading: '正在启动 Pi Video Studio…',
    ownerOnly: '仅 Roam 所有者可访问视频工作流',
  },
});
