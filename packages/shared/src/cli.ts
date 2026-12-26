import type { FeatureServices } from './feature.js';

type CliRegistration = Record<'on' | 'registerTool' | 'registerCommand', unknown>;

export function cliFeatureHost<
  T extends CliRegistration &
    Omit<FeatureServices, 'correlationEnvironment' | 'commandFailureLevel'>,
>(
  api: T,
): FeatureServices & { listen: T['on']; tool: T['registerTool']; command: T['registerCommand'] } {
  return {
    listen: api.on,
    tool: api.registerTool,
    command: api.registerCommand,
    getActiveTools: api.getActiveTools,
    setActiveTools: api.setActiveTools,
    getAllTools: api.getAllTools,
    appendEntry: api.appendEntry,
    sendUserMessage: api.sendUserMessage,
    events: api.events,
    exec: api.exec,
    ...(api.getFlag ? { getFlag: api.getFlag } : {}),
    correlationEnvironment: process.env,
    commandFailureLevel: 'warning',
    errorHost: api,
  };
}
