import { existsSync } from 'node:fs';
import type { FeatureContext, FeatureHost } from '@amaster.ai/pi-shared';
import { isProjectTrusted } from '@amaster.ai/pi-shared/settings';
import { ensureLarkCli, getLarkCliSkillsDir, initLarkCli } from './cli.js';
import { loadLarkConfig } from './config.js';

export function registerFeature(host: FeatureHost, bundledSkills: string): void {
  let skillsDir: string | undefined;

  host.listen('session_start', async (_event: unknown, ctx: FeatureContext) => {
    const config = loadLarkConfig(ctx.cwd, isProjectTrusted(ctx));
    if (!config?.appId || !config?.appSecret) return;

    if (existsSync(bundledSkills)) {
      skillsDir = bundledSkills;
    }

    const signal = ctx.signal;
    try {
      const file = await ensureLarkCli(signal);
      signal?.throwIfAborted();
      await initLarkCli(config, signal).catch(() => {
        // JSON parse failures can include parts of the credential file.
        throw new Error('请检查 lark-cli 配置文件及其读写权限。');
      });
      const discovered = await getLarkCliSkillsDir(file, signal);
      signal?.throwIfAborted();
      skillsDir = discovered ?? skillsDir;
      ctx.ui.setStatus?.('pi-lark', 'lark-cli: ready');
    } catch (err) {
      if (signal?.aborted) return;
      ctx.ui.notify(
        `pi-lark: 初始化失败 — ${err instanceof Error ? err.message : String(err)}`,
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
