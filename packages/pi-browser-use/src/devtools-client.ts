import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { classifyError, SafeToolError } from '@amaster.ai/pi-shared';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  type BrowserUseConfig,
  buildSubprocessEnv,
  configToArgs,
  resolveConfig,
} from './config.js';
import { browserPreparationBlocked } from './preparation-blocked.js';
import type { ManagedBrowser } from './session-backend.js';
import { BrowserSessionClient } from './session-client.js';
import {
  BrowserSessionError,
  BrowserToolNotDispatched,
  type SessionAction,
  scriptValue,
} from './session-control.js';

const MCP_TIMEOUT_MS = 50_000;
const TOOL_WAIT_MS = 40_000;
const MCP_HEALTH_TIMEOUT_MS = 5_000;
const MCP_HEALTH_CHECK_INTERVAL_MS = 10_000;
const MCP_STDERR_LIMIT = 4_096;
const MCP_SYSTEM_ERROR_CODE_PATTERN =
  /\b(?:EACCES|EADDRINUSE|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|EMFILE|ENFILE|ENOENT|ENOTEMPTY|ENOTFOUND|EPERM|ETIMEDOUT)\b/;
const CHROME_LAUNCH_FAILURE = /^(?:Error: )?failed to launch (?:the )?(?:browser|chrome)\b/i;
const require = createRequire(import.meta.url);

// Resolved lazily at connect time so extension load does no filesystem work.
function resolveChromeDevToolsMcpEntrypoint(): string {
  const packagePath = require.resolve('chrome-devtools-mcp/package.json');
  const pkg = require(packagePath) as { bin?: Record<string, string> };
  const bin = pkg.bin?.['chrome-devtools-mcp'];
  if (!bin) {
    throw new Error('chrome-devtools-mcp package does not declare its chrome-devtools-mcp binary');
  }
  return join(dirname(packagePath), bin);
}

function requestOptions(timeout: number, signal?: AbortSignal) {
  return signal ? { signal, timeout } : { timeout };
}

function safeMcpSystemErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && value.match(MCP_SYSTEM_ERROR_CODE_PATTERN)?.[0] === value
    ? value
    : undefined;
}

function summarizeMcpFailure(stderr: string, errorName: string, errorCode?: string): string {
  const systemError =
    safeMcpSystemErrorCode(errorCode) ?? stderr.match(MCP_SYSTEM_ERROR_CODE_PATTERN)?.[0];
  if (systemError === 'EMFILE' || systemError === 'ENFILE')
    return `MCP subprocess exhausted file descriptors (${systemError}). Close unused browser sessions before retrying.`;
  if (systemError) return `MCP subprocess failed (${systemError}).`;
  if (/could not find (?:chrome|browser)/i.test(stderr)) {
    return 'Chrome executable was not found.';
  }
  if (/failed to launch (?:the )?(?:browser|chrome)/i.test(stderr)) {
    return 'Chrome failed to launch.';
  }
  if (/(?:browser|chrome).+already running|profile.+in use/i.test(stderr)) {
    return 'Chrome profile is already in use.';
  }
  const safeErrorName = [
    'Error',
    'TypeError',
    'RangeError',
    'SyntaxError',
    'TimeoutError',
    'AbortError',
  ].includes(errorName)
    ? errorName
    : 'UnknownError';
  return `MCP transport failed (${safeErrorName}).`;
}

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'ready'
  | 'reconnecting'
  | 'failed'
  | 'stalled'
  | 'closing';

/**
 * MCP client that spawns chrome-devtools-mcp as a subprocess and communicates
 * over stdio.  Owns the child-process lifecycle: connect() starts it, close() kills it.
 */
export class DevToolsClient {
  private sessionClient: BrowserSessionClient | undefined;
  private client: Client | null = null;
  private config: BrowserUseConfig;
  private state: ConnectionState = 'disconnected';
  private connectPromise: Promise<void> | null = null;
  private generation = 0;
  private hasConnected = false;
  private explicitlyClosed = false;
  private lastHealthCheckAt = 0;
  private launchFailures = 0;
  private launchRetryAt = 0;

  constructor(config?: BrowserUseConfig, browser?: ManagedBrowser) {
    this.config = resolveConfig(config);
    if (browser && !this.config.session?.enabled)
      throw new Error('A runtime browser binding requires enabled browser sessions.');
    if (this.config.session?.enabled)
      this.sessionClient = new BrowserSessionClient(this.config, browser);
  }

  getState(): ConnectionState {
    if (this.sessionClient) return this.sessionClient.getState();
    return this.state;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.sessionClient) return this.sessionClient.connect(signal);
    if (this.state === 'stalled')
      throw new BrowserSessionError(
        'Browser tools are stalled. The previous action may have completed. Automatic reattachment is unavailable for this connection; inspect the original browser externally before explicitly starting another session.',
      );
    if (this.state === 'ready') return;
    if (this.connectPromise) return this.connectPromise;

    this.explicitlyClosed = false;
    this.connectPromise = this.openConnection(signal);
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async openConnection(signal?: AbortSignal): Promise<void> {
    this.state = this.hasConnected ? 'reconnecting' : 'connecting';
    const args = configToArgs(this.config);
    const generation = ++this.generation;

    let client: Client | null = null;
    let stderr = '';
    let transportErrorCode: string | undefined;

    try {
      // Imported lazily: the MCP SDK is heavy and only needed once a session actually connects.
      const [{ Client }, { StdioClientTransport }] = await Promise.all([
        import('@modelcontextprotocol/sdk/client/index.js'),
        import('@modelcontextprotocol/sdk/client/stdio.js'),
      ]);

      const transport = new StdioClientTransport({
        command: process.env.PI_BROWSER_USE_NODE?.trim() || process.execPath,
        // SDK types omit the undefined values Node supports for overriding inherited defaults.
        env: buildSubprocessEnv(
          process.env,
          this.config.envAllowlist,
          this.config.envBlocklist,
        ) as Record<string, string>,
        args: [resolveChromeDevToolsMcpEntrypoint(), ...args],
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (chunk) => {
        stderr = `${stderr}${String(chunk)}`.slice(-MCP_STDERR_LIMIT);
      });

      client = new Client({ name: 'pi-browser-use', version: '0.1.0' }, { capabilities: {} });
      this.client = client;

      transport.onerror = (error: Error) => {
        if (generation !== this.generation) return;
        transportErrorCode = safeMcpSystemErrorCode((error as Error & { code?: unknown }).code);
        console.error(
          `[pi-browser-use] chrome-devtools-mcp transport error (${transportErrorCode ?? classifyError(error).errorCategory})`,
        );
        void this.disconnectUnhealthyClient(generation);
      };
      transport.onclose = () => this.markDisconnected(generation);

      await client.connect(transport, requestOptions(MCP_TIMEOUT_MS, signal));
      if (generation !== this.generation) return;
      this.state = 'ready';
      this.hasConnected = true;
      this.lastHealthCheckAt = Date.now();
    } catch (error) {
      if (generation === this.generation) {
        ++this.generation;
        this.client = null;
        this.state = 'failed';
      }
      try {
        await client?.close();
      } catch {
        // The failed transport may already be closed.
      }
      if (signal?.aborted) throw error;
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      const errorCode =
        error instanceof Error
          ? safeMcpSystemErrorCode((error as Error & { code?: unknown }).code)
          : undefined;
      const diagnostic = summarizeMcpFailure(stderr, errorName, transportErrorCode ?? errorCode);
      console.error(`[pi-browser-use] browser connection failed: ${diagnostic}`);
      throw new SafeToolError('Browser connection', error, diagnostic);
    }
  }

  private markDisconnected(generation: number): void {
    if (generation !== this.generation || this.state === 'closing' || this.state === 'stalled')
      return;
    ++this.generation;
    this.client = null;
    this.state = 'disconnected';
  }

  private async disconnectUnhealthyClient(generation: number): Promise<void> {
    if (generation !== this.generation || this.state === 'closing' || this.state === 'stalled')
      return;
    const failedClient = this.client;
    this.markDisconnected(generation);
    if (!failedClient) return;

    try {
      await failedClient.close();
    } catch {
      console.error('[pi-browser-use] failed to close unhealthy MCP client');
    }
  }

  async ping(signal?: AbortSignal): Promise<boolean> {
    if (this.sessionClient) {
      if (this.sessionClient.getState() !== 'ready') return false;
      try {
        const status = await this.sessionClient.control('status', signal);
        return (
          this.sessionClient.getState() === 'ready' &&
          'state' in status &&
          ['idle', 'active', 'retained'].includes(String(status.state)) &&
          'toolState' in status &&
          status.toolState === 'ready'
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        return false;
      }
    }
    if (this.state !== 'ready' || !this.client) return false;

    const generation = this.generation;
    try {
      await this.client.ping(requestOptions(MCP_HEALTH_TIMEOUT_MS, signal));
      if (generation !== this.generation) return false;
      this.lastHealthCheckAt = Date.now();
      return true;
    } catch (error) {
      if (signal?.aborted) throw error;
      await this.disconnectUnhealthyClient(generation);
      return false;
    }
  }

  async ensureReady(signal?: AbortSignal): Promise<void> {
    const blocked = browserPreparationBlocked();
    if (blocked) throw new BrowserSessionError(blocked.message, undefined, blocked.code);
    if (this.sessionClient) return this.sessionClient.connect(signal);
    if (this.explicitlyClosed) throw new BrowserSessionError('Client not connected.');

    if (this.state === 'ready') {
      const healthCheckIsFresh = Date.now() - this.lastHealthCheckAt < MCP_HEALTH_CHECK_INTERVAL_MS;
      if (healthCheckIsFresh || (await this.ping(signal))) return;
    }

    await this.connect(signal);
  }

  async listAllTools(signal?: AbortSignal): Promise<Tool[]> {
    signal?.throwIfAborted();
    if (this.sessionClient) {
      const { session: _session, ...config } = this.config;
      const discovery = new DevToolsClient(config);
      try {
        return await discovery.listAllTools(signal);
      } finally {
        await discovery.close();
      }
    }
    await this.ensureReady(signal);
    const client = this.client;
    if (!client) throw new Error('Client not connected');

    const allTools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const result = await client.listTools(
        cursor ? { cursor } : undefined,
        requestOptions(MCP_TIMEOUT_MS, signal),
      );
      allTools.push(...result.tools);
      cursor = result.nextCursor;
    } while (cursor);

    return allTools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    content?: Array<{
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }>;
    isError?: boolean;
  }> {
    const blocked = browserPreparationBlocked();
    if (blocked) throw new BrowserSessionError(blocked.message, undefined, blocked.code);
    if (this.sessionClient) return this.sessionClient.callTool(name, args, signal);
    signal?.throwIfAborted();
    if (this.launchRetryAt > Date.now())
      throw new BrowserSessionError(
        'This browser tool was not sent. Wait for the local Chrome launch backoff before retrying.',
        undefined,
        'browser_launch_backoff',
      );
    const callerSignal = signal;
    signal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(MCP_TIMEOUT_MS)]);
    let client: Client;
    try {
      signal.throwIfAborted();
      await this.ensureReady(signal);
      signal.throwIfAborted();
      if (!this.client) throw new BrowserSessionError('Client not connected.');
      client = this.client;
    } catch (error) {
      callerSignal?.throwIfAborted();
      throw new BrowserToolNotDispatched(error);
    }
    if (['navigate_page', 'new_page', 'wait_for'].includes(name)) {
      const timeout = args.timeout;
      if (
        timeout === undefined ||
        (typeof timeout === 'number' && (timeout === 0 || timeout > TOOL_WAIT_MS))
      )
        args = { ...args, timeout: TOOL_WAIT_MS };
    }

    try {
      const result = (await client.callTool(
        { name, arguments: args },
        undefined,
        requestOptions(MCP_TIMEOUT_MS, signal),
      )) as {
        content?: Array<{
          type: string;
          text?: string;
          data?: string;
          mimeType?: string;
        }>;
        isError?: boolean;
      };
      if (!this.config.wsEndpoint && !this.config.browserUrl && !this.config.autoConnect) {
        if (!result.isError) {
          this.launchFailures = 0;
          this.launchRetryAt = 0;
        } else if (
          result.content?.some(
            (item) =>
              item.type === 'text' && CHROME_LAUNCH_FAILURE.test(item.text?.slice(0, 128) ?? ''),
          )
        ) {
          this.launchFailures = Math.min(this.launchFailures + 1, 8);
          if (this.launchFailures >= 3)
            this.launchRetryAt =
              Date.now() + Math.min(30_000, 1000 * 2 ** (this.launchFailures - 3));
        }
      }
      return result;
    } catch (error) {
      if (
        !this.explicitlyClosed &&
        (this.client === client || !this.client) &&
        (signal.aborted || classifyError(error).errorCategory === 'timeout')
      ) {
        this.state = 'stalled';
        console.error(
          '[pi-browser-use] browser tool execution stalled; recovery required (phase=tool)',
        );
      }
      if (signal.aborted) throw error;
      if ((this.state !== 'ready' && this.state !== 'stalled') || this.client !== client) {
        throw new SafeToolError(
          'Browser tool call',
          error,
          'The browser connection was lost. The action may have completed; inspect the current page before retrying.',
        );
      }
      const failure = new SafeToolError(
        'Browser tool call',
        error,
        'The action may have completed. Inspect the current page before retrying.',
      );
      console.error(
        `[pi-browser-use] upstream tool call failed (category=${failure.errorCategory})`,
      );
      throw failure;
    }
  }

  /** Cleanup must keep the original MCP connection and its page IDs. */
  async removeSessionMarker(pageId: number, nonce: string, signal: AbortSignal): Promise<void> {
    const client = this.client;
    if (this.state !== 'ready' || !client)
      throw new BrowserSessionError('The marker connection is no longer available.');
    const pages = CallToolResultSchema.parse(
      await client.callTool(
        { name: 'list_pages', arguments: {} },
        undefined,
        requestOptions(MCP_TIMEOUT_MS, signal),
      ),
    );
    const pageList = pages.content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n');
    if (pages.isError || (pageList.match(/^\d+: /gm)?.length ?? 0) < 2)
      throw new BrowserSessionError('Cannot safely remove the last browser page.');
    const result = await client.callTool(
      {
        name: 'evaluate_script',
        arguments: {
          pageId,
          function: `() => { if (globalThis.__piBrowserRetention !== ${JSON.stringify(nonce)}) return false; window.close(); return window.closed; }`,
        },
      },
      undefined,
      requestOptions(MCP_TIMEOUT_MS, signal),
    );
    if (scriptValue(result) !== true)
      throw new BrowserSessionError('The original browser marker could not be removed.');
  }

  async close(): Promise<void> {
    if (this.sessionClient) return this.sessionClient.close();
    if (this.explicitlyClosed) return;
    this.explicitlyClosed = true;
    this.state = 'closing';
    const client = this.client;
    ++this.generation;
    this.client = null;
    try {
      if (client) await client.close();
    } finally {
      this.state = 'disconnected';
    }
  }

  async sessionControl(action: SessionAction, signal?: AbortSignal): Promise<object> {
    if (!this.sessionClient) throw new Error('Browser session retention is not configured.');
    return this.sessionClient.control(action, signal);
  }
}
