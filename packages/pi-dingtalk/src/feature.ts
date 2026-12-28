import { existsSync } from 'node:fs';
import type { FeatureContext, FeatureHost } from '@amaster.ai/pi-shared';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import { ensureDws, getDwsSkillsDir, initDws } from './cli.js';
import { loadDingTalkConfig } from './config.js';

export function registerFeature(host: FeatureHost, bundledSkills: string): void {
  let skillsDir: string | undefined;

  host.listen('session_start', async (_event: unknown, ctx: FeatureContext) => {
    const config = loadDingTalkConfig(ctx.cwd, isProjectTrusted(ctx));
    if (!config?.clientId || !config?.clientSecret) return;

    if (existsSync(bundledSkills)) {
      skillsDir = bundledSkills;
    }

    const signal = ctx.signal;
    try {
      const file = await ensureDws(signal);
      await initDws(file, config, signal);
      const discovered = await getDwsSkillsDir(file, signal);
      signal?.throwIfAborted();
      skillsDir = discovered ?? skillsDir;
      ctx.ui.setStatus?.('pi-dingtalk', 'dws: ready');
    } catch (err) {
      if (signal?.aborted) return;
      ctx.ui.notify(
        `pi-dingtalk: 初始化失败 — ${err instanceof Error ? err.message : String(err)}`,
        'warning',
      );
    }
  });

  host.listen('resources_discover', () => {
    if (skillsDir) {
      return { skillPaths: [skillsDir] };
    }
    return {};
  });

  host.listen('session_shutdown', async () => {
    skillsDir = undefined;
  });
}
