// Data only: settings and diagnostics can use the same definitions without importing adapters.
// Keep the media-host exception opt-in for existing providers behind fake-IP DNS.
export const PROVIDERS = {
  ark: {
    label: 'Volcengine Ark',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    trustMediaHost: true,
  },
  kling: { label: 'Kling', baseUrl: 'https://api-singapore.klingai.com', trustMediaHost: true },
  dashscope: {
    label: 'DashScope',
    baseUrl: 'https://dashscope.aliyuncs.com',
    trustMediaHost: true,
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    trustMediaHost: true,
  },
  newapi: { label: 'NewAPI', baseUrl: undefined, trustMediaHost: true },
  minimax: { label: 'MiniMax', baseUrl: 'https://api.minimax.io', trustMediaHost: true },
  sand: { label: 'Sand AI', baseUrl: 'https://api.sand.ai/compatible/ark/api/v3' },
  loopling: { label: 'loopling', baseUrl: 'https://loopling.ai/v1' },
} satisfies Record<string, { label: string; baseUrl: string | undefined; trustMediaHost?: true }>;
