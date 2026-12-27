import { existsSync } from 'node:fs';
import type { FeatureContext, FeatureHost } from '@amaster.ai/pi-shared';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import { ensureWeComCli, getWeComCliSkillsDir, isWeComCliAuthenticated } from './cli.js';
import { loadWeComConfig } from './config.js';

export function registerFeature(host: FeatureHost, bundledSkills: string): void {
  let skillsDir: string | undefined;

  host.listen('session_start', async (_event: unknown, ctx: FeatureContext) => {
    const config = loadWeComConfig(ctx.cwd, isProjectTrusted(ctx));
    if (!config?.botId || !config?.botSecret) return;

    if (existsSync(bundledSkills)) {
      skillsDir = bundledSkills;
    }

    const signal = ctx.signal;
    try {
      const file = await ensureWeComCli(signal);
      const discovered = await getWeComCliSkillsDir(file, signal);
      signal?.throwIfAborted();
      skillsDir = discovered ?? skillsDir;
      ctx.ui.setStatus?.('pi-wecom', 'wecom-cli: ready');
      if (!(await isWeComCliAuthenticated(file, signal))) {
        ctx.ui.notify(
          'pi-wecom: wecom-cli 未认证，请运行 wecom-cli auth init --noninteractive 完成扫码认证',
          'warning',
        );
      }
    } catch (err) {
      if (signal?.aborted) return;
      ctx.ui.notify(
        `pi-wecom: 初始化失败 — ${err instanceof Error ? err.message : String(err)}`,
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
