import type { FeatureContext, FeatureEvents } from '@amaster.ai/pi-shared';
import { authorizePiToolCall, resolvePiSecurityConfig } from './feature.js';

/** Recheck local policy for each unattended call without foreground approvals or grants. */
export async function authorizeBackgroundToolCall(
  event: FeatureEvents['tool_call'],
  context: FeatureContext & { signal: AbortSignal },
) {
  const { requestApproval: _foreground, ...ctx } = context;
  ctx.signal.throwIfAborted();
  const result = await authorizePiToolCall(
    event,
    { ...ctx, hasUI: false },
    {
      settingsBacked: true,
      config: resolvePiSecurityConfig(),
      auditLog: [],
      grants: [],
    },
  );
  ctx.signal.throwIfAborted();
  return result;
}
