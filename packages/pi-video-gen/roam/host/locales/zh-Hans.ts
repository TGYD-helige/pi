import type { en } from './en.ts';

const label = (shot: string) => (shot ? `镜头 ${shot}` : '成片');
export const zhHans = {
  note: '使用会话机器配置的生成服务，可能产生费用。',
  hidden: '此处已禁用生成。',
  settings: '模型、设置和诊断',
  generate: '生成视频',
  capabilities: '模型能力',
  render: '渲染分镜',
  compose: '合成视频',
  title: '视频工作台',
  preview: '视频预览',
  reading: '正在读取任务',
  needFolder: '请在有工作目录的项目或会话中打开',
  readFailed: '无法读取任务，请检查文件权限、镜头数量和素材大小',
  loading: '正在加载视频工作台…',
  ownerOnly: '请使用 Roam 所有者账号打开视频工作台。',
  unavailable: '无法加载视频工作台，请重新打开。',
  canvasDraft: (text: string) => `【画布 · ${text}】`,
  videoDraft: (job: string, shot: number, take: number, frame: number, time: string) =>
    `【视频 · ${job ? `任务 ${job} · ` : ''}镜头 ${shot} · V${take} · 第 ${frame} 帧 · ${job ? '预览时间 ' : ''}${time}s】`,
  outputOnly: (_shot: string) => `此任务仅支持查看成片。`,
  missingHash: (shot: string) => `镜头 ${shot} 缺少本地视频校验记录，请检查任务文件。`,
  invalidHash: (_shot: string) => `没有有效的成片校验记录，无法验证视频。`,
  sizeLimit: (shot: string) => `${label(shot)}缺失或超过大小限制`,
  insecure: (_shot: string) => `校验视频需要 HTTPS 或本机连接`,
  hashMismatch: (shot: string) => `${label(shot)} 校验失败，与渲染记录不符，请恢复原始视频后重试。`,
} satisfies typeof en;
