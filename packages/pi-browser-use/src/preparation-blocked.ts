const PREPARATION_BLOCKED_ENV = 'MIRRORX_BROWSER_PREPARATION_BLOCKED_CODE';
const BLOCKED_CODE = /^[a-z0-9_]{1,64}$/;

export type BrowserPreparationBlockedCode = 'browser_profile_busy' | 'browser_preparation_blocked';

export interface BrowserPreparationBlocked {
  code: BrowserPreparationBlockedCode;
  message: string;
}

/**
 * Detect a host-reported browser preparation blocker before opening a connection.
 * The host projects `browser_profile_busy` when another execution still holds the
 * stable Profile lease; connecting to `/unavailable` would otherwise surface only
 * a generic Chrome connection failure.
 */
export function browserPreparationBlocked(
  env: Record<string, string | undefined> = process.env,
): BrowserPreparationBlocked | undefined {
  const raw = env[PREPARATION_BLOCKED_ENV]?.trim();
  if (!raw) return undefined;
  const safeCode = BLOCKED_CODE.test(raw) ? raw : undefined;
  const code: BrowserPreparationBlockedCode =
    safeCode === 'browser_profile_busy' ? 'browser_profile_busy' : 'browser_preparation_blocked';
  const message =
    code === 'browser_profile_busy'
      ? 'Browser preparation is blocked because the browser profile is still in use by another session (browser_profile_busy). This run has no usable browser endpoint. Wait for that session to release the profile, then start a new run; retrying or releasing the browser session in this run will not help.'
      : `Browser preparation is blocked${safeCode ? ` (${safeCode})` : ''}. This run has no usable browser endpoint. Resolve the blocker on the browser service, then start a new run; retrying browser tools in this run will not help.`;
  return { code, message };
}
