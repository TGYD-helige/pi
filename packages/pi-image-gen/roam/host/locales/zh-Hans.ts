import type { en } from './en.ts';

const createDraft = (stem: string) =>
  `请调用 image_generate 生成图片，使用 outputDir=".pi/images" 和 filename="${stem}"，保存到 .pi/images/。画面要求：`;
export const zhHans = {
  note: '使用会话机器配置的生成服务，可能产生费用。',
  hidden: '此处已禁用生成。',
  settings: '列出模型和重新加载设置',
  generate: '生成图片',
  title: '图片工作台',
  preview: '图片预览',
  refreshStudio: '请刷新工作台后重试',
  importUnknown: '导入结果未确认，请刷新检查',
  operationFailed: '操作失败，请检查工作目录权限并刷新图片',
  needFolder: '请在已选择工作目录的项目或会话中打开图片工作台。',
  loading: '正在加载图片工作台…',
  unavailable: '无法打开图片工作台，请检查所有者身份和目录权限。',
  createDraft: createDraft,
  referenceDraft: (action: string, path: string, stem: string, digest: string) => {
    if (action === 'video')
      return `请用 video_capabilities 确认模型支持首帧，再用 video_generate 将这张图片用作视频首帧，请同时传入 firstFrame=${path} 和 firstFrameSha256="${digest}"，校验失败时请重新选图。生成前请先确认时长和费用。镜头要求：`;
    return action === 'edit'
      ? `以 ${path} 为参考图，使用 image=[${path}] 和 imageSha256="${digest}"，校验失败请重新选图。${createDraft(stem)}`
      : `【参考图 ${path}】 `;
  },
} satisfies typeof en;
