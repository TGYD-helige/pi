import { describe, expect, it, vi } from 'vitest';
import {
  agentToolErrorResult,
  classifyError,
  createModelErrorCapture,
  describeToolError,
  modelResponseError,
  SafeToolError,
  UpstreamError,
  withAgentToolErrors,
} from '../tool-errors.js';

describe('tool errors', () => {
  it('preserves a successful result even when its data uses an error field', async () => {
    const data = {
      content: [{ type: 'text', text: 'Valid result' }],
      structuredContent: { error: 'a data field' },
    };
    const execute = withAgentToolErrors(
      {
        name: 'fixture',
        async execute() {
          return data;
        },
      },
      {},
      'fixture',
    );
    await expect(execute()).resolves.toBe(data);
  });

  it('returns the same error data to modern hosts and throws formatted text on legacy hosts', async () => {
    const error = {
      code: 'snapshot_required',
      message: 'Action refused.',
      cause: { source: 'Driver', message: 'The current page has no snapshot.' },
      recovery: 'Run take_snapshot, then retry the action.',
    };
    const tool = {
      name: 'fixture',
      async execute() {
        return agentToolErrorResult(error);
      },
    };
    const text =
      '[snapshot_required] Action refused.\nCause (Driver): The current page has no snapshot.\nRecovery: Run take_snapshot, then retry the action.';
    await expect(
      withAgentToolErrors(tool, { registerMcpServer() {} }, 'fixture')(),
    ).resolves.toEqual({
      isError: true,
      content: [{ type: 'text', text }],
      structuredContent: { error },
    });
    await expect(withAgentToolErrors(tool, {}, 'fixture')()).rejects.toThrow(text);
  });

  it('keeps provider metadata on thrown upstream errors across both hosts', async () => {
    const cause = { source: 'Search', message: 'quota exhausted', code: 'QUOTA' };
    const tool = {
      name: 'fixture',
      async execute(): Promise<never> {
        throw new UpstreamError('Search failed.', cause, 429);
      },
    };
    const run = withAgentToolErrors(tool, { registerMcpServer() {} }, 'fixture');
    await expect(run()).resolves.toMatchObject({
      isError: true,
      structuredContent: { httpStatus: 429, error: { code: 'http_error', cause } },
    });
    await expect(withAgentToolErrors(tool, {}, 'fixture')()).rejects.toThrow(
      'Cause (Search): quota exhausted',
    );
  });

  it('wraps thrown HTTP errors with upstream cause for both host versions and logs only the classification', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tool = {
      name: 'fixture',
      async execute(): Promise<never> {
        throw new Error('HTTP 502: Upstream gateway unavailable');
      },
    };
    const hint = 'The action may have completed. Inspect the current state before retrying.';
    const message = `fixture failed (HTTP 502). ${hint}`;
    const text = `[http_error] ${message}\nCause: HTTP 502: Upstream gateway unavailable`;
    try {
      await expect(
        withAgentToolErrors(tool, { registerMcpServer() {} }, 'fixture', hint)(),
      ).resolves.toMatchObject({
        isError: true,
        content: [{ type: 'text', text }],
        structuredContent: {
          error: {
            code: 'http_error',
            message,
            cause: { message: 'HTTP 502: Upstream gateway unavailable' },
          },
          errorCategory: 'http_error',
          httpStatus: 502,
        },
      });
      await expect(withAgentToolErrors(tool, {}, 'fixture', hint)()).rejects.toMatchObject({
        message: text,
      });
      expect(log.mock.calls).toEqual([
        ['[fixture] fixture failed (category=http_error, HTTP 502)'],
        ['[fixture] fixture failed (category=http_error, HTTP 502)'],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('exposes a safe cancellation when the provider rejects after abort', async () => {
    const ctl = new AbortController();
    const tool = {
      name: 'fixture',
      async execute(_id: string, _args: object, signal: AbortSignal) {
        ctl.abort(new Error('private abort reason'));
        expect(signal.aborted).toBe(true);
        throw new Error('private provider response');
      },
    };
    await expect(
      withAgentToolErrors(tool, {}, 'fixture')('call', {}, ctl.signal),
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: '[cancelled] The tool call was cancelled.',
    });
  });

  it('preserves streamed response metadata, consumption, and cloning', async () => {
    const source = new Response('{"ok":true}', {
      status: 201,
      statusText: 'Created',
      headers: { 'x-test': 'value' },
    });
    Object.defineProperties(source, {
      url: { value: 'https://example.com/result' },
      redirected: { value: true },
      type: { value: 'basic' },
    });
    const errors = createModelErrorCapture();
    const response = await errors.fetchOptions('openai-completions', async () => source).fetch!(
      'https://example.com',
    );
    expect(response).toBeInstanceOf(Response);
    expect(response.bodyUsed).toBe(false);
    const clone = response.clone();
    for (const item of [response, clone]) {
      expect(item.url).toBe(source.url);
      expect(item.redirected).toBe(true);
      expect(item.type).toBe('basic');
      expect(item.status).toBe(201);
      expect(item.headers.get('x-test')).toBe('value');
    }
    await expect(Promise.all([response.json(), clone.json()])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(response.bodyUsed).toBe(true);
    expect(() => response.clone()).toThrow();
  });

  it('cancels and unlocks a pending response body read', async () => {
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ cancel });
    const errors = createModelErrorCapture();
    const response = await errors.fetchOptions(
      'openai-completions',
      async () => new Response(source),
    ).fetch!('https://example.com');
    const reader = response.body!.getReader();
    const pending = reader.read();
    await reader.cancel('caller cancelled');
    await expect(pending).resolves.toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalledWith('caller cancelled');
    expect(source.locked).toBe(false);
    reader.releaseLock();
    expect(errors.error('Model', { stopReason: 'aborted' }).errorCategory).toBe('cancelled');
  });

  it('captures network causes before flattening and clears recovered transport failures', async () => {
    const errors = createModelErrorCapture();
    const raw = new TypeError('fetch failed', {
      cause: Object.assign(new Error('test-token'), { code: 'ECONNRESET' }),
    });
    const request = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(raw)
      .mockResolvedValueOnce(new Response('{}'));
    const wrapped = errors.fetchOptions('openai-completions', request).fetch!;
    errors.run(() => {});
    await expect(wrapped('https://example.com')).rejects.toBe(raw);
    expect(
      errors.error('Model', { stopReason: 'error', errorMessage: 'fetch failed' }).errorCategory,
    ).toBe('network_error');
    expect(JSON.stringify(errors.error('Model', { stopReason: 'error' }))).not.toContain(
      'test-token',
    );
    await wrapped('https://example.com');
    expect(errors.error('Model', { stopReason: 'error' }).errorCategory).toBe('request_failed');
    expect(errors.fetchOptions('google-generative-ai', request)).toEqual({});
    expect(errors.fetchOptions('google-vertex', request)).toEqual({});
    expect(errors.fetchOptions('bedrock-converse-stream', request)).toEqual({});
    // A virtual model may route to an SDK that rejects custom fetch.
    expect(errors.fetchOptions('pi-virtual', request)).toEqual({});
  });

  it('clears an earlier HTTP status when a later fetch fails without a recognized cause', async () => {
    const errors = createModelErrorCapture();
    const raw = new Error('test-token');
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockRejectedValueOnce(raw);
    const wrapped = errors.fetchOptions('openai-completions', request).fetch!;
    await wrapped('https://example.com');
    await expect(wrapped('https://example.com')).rejects.toBe(raw);
    expect(errors.error('Model', { stopReason: 'error' }).errorCategory).toBe('request_failed');
    expect(errors.error('Model', { stopReason: 'error' }).httpStatus).toBeUndefined();
  });

  it('uses a later terminal timeout instead of an earlier retryable HTTP failure', async () => {
    const errors = createModelErrorCapture();
    const request = errors.fetchOptions(
      'openai-completions',
      async () => new Response('', { status: 503 }),
    ).fetch!;
    errors.run(() => {});
    await request('https://example.com');
    expect(
      errors.error('Model', { stopReason: 'error', errorMessage: 'request timed out' })
        .errorCategory,
    ).toBe('timeout');
  });

  it('retains a synchronously thrown model cause with its upstream message', () => {
    const errors = createModelErrorCapture();
    expect(() =>
      errors.run(() => {
        throw new TypeError('connection reset by peer', {
          cause: Object.assign(new Error(), { code: 'ECONNRESET' }),
        });
      }),
    ).toThrow();
    const failure = errors.error('Model', { stopReason: 'error', errorMessage: 'fetch failed' });
    expect(failure.errorCategory).toBe('network_error');
    expect(failure.upstreamMessage).toBe('connection reset by peer');
    errors.run(() => {});
    expect(errors.error('Model', { stopReason: 'error' }).errorCategory).toBe('request_failed');
  });

  it.each([
    ['TimeoutError: upstream slow', 'error', 'timeout'],
    ['request timed out: upstream slow', 'error', 'timeout'],
    ['The operation was aborted due to timeout', 'error', 'timeout'],
    ['AbortError: user stopped', 'error', 'cancelled'],
    ['aborted by peer', 'aborted', 'cancelled'],
    ['model not found', 'error', 'request_failed'],
    ['x'.repeat(1024) + 'TimeoutError', 'error', 'request_failed'],
  ])('recovers surviving model error categories and preserves the upstream message', (errorMessage, stopReason, category) => {
    const failure = modelResponseError('Model', { errorMessage, stopReason });
    expect(classifyError(failure)).toEqual({ errorCategory: category });
    expect(failure.upstreamMessage).toBe(errorMessage);
  });

  it.each([
    [new DOMException('deadline exceeded', 'TimeoutError'), 'timeout', 'deadline exceeded'],
    [new DOMException('caller cancelled', 'AbortError'), 'cancelled', 'caller cancelled'],
    [
      new Error('outer failure', { cause: new DOMException('inner timeout', 'TimeoutError') }),
      'timeout',
      'outer failure',
    ],
    [
      Object.assign(new Error('aborted timeout'), {
        name: 'AbortError',
        cause: new DOMException('inner', 'TimeoutError'),
      }),
      'timeout',
      'aborted timeout',
    ],
    [
      Object.assign(new Error('raw detail'), { errorCategory: 'unknown_cat' }),
      'request_failed',
      'raw detail',
    ],
    [
      Object.assign(new Error('socket timed out'), { code: 'ETIMEDOUT' }),
      'timeout',
      'socket timed out',
    ],
    [Object.assign(new Error('mcp timeout'), { code: -32001 }), 'timeout', 'mcp timeout'],
    [
      new TypeError('body stalled', {
        cause: Object.assign(new Error('body timeout'), { code: 'UND_ERR_BODY_TIMEOUT' }),
      }),
      'timeout',
      'body stalled',
    ],
    [Object.assign(new Error('reset'), { code: 'ECONNRESET' }), 'network_error', 'reset'],
    [
      new Error('provider API error 503: overloaded'),
      'http_error',
      'provider API error 503: overloaded',
    ],
    [
      new Error('upstream body mentions timeout'),
      'request_failed',
      'upstream body mentions timeout',
    ],
    ['plain string error', 'request_failed', 'plain string error'],
  ])('classifies %s and preserves upstream cause', (error, category, expectedCause) => {
    const result = describeToolError('Fixture', error);
    expect(result.errorCategory).toBe(category);
    expect(result.cause).toBe(expectedCause);
  });

  it('retains HTTP status, classification, and upstream message across SafeToolError boundaries', () => {
    const error = new SafeToolError('Fixture', new Error('HTTP 429: rate limit exceeded'));
    expect(classifyError(error)).toEqual({ errorCategory: 'http_error', httpStatus: 429 });
    expect(error.message).toContain('HTTP 429');
    expect(error.upstreamMessage).toBe('HTTP 429: rate limit exceeded');
    const described = describeToolError('Outer boundary', error);
    expect(described.error).toBe(error.message);
    expect(described.cause).toBe('HTTP 429: rate limit exceeded');
  });

  it('preserves write uncertainty without recommending an automatic retry', () => {
    const result = describeToolError(
      'Send',
      new DOMException('secret', 'TimeoutError'),
      'Delivery may have completed. Inspect delivery state before retrying.',
    );
    expect(result.error).toContain('timed out');
    expect(result.error).toContain('Delivery may have completed');
    expect(result.error).not.toContain('retry later');
  });

  it('preserves explicit HTTP status even when the response body mentions a timeout', () => {
    const error = Object.assign(new Error('The request timed out'), { status: 504 });
    expect(classifyError(error)).toEqual({ errorCategory: 'http_error', httpStatus: 504 });
    const described = describeToolError('Provider request', error);
    expect(described).toMatchObject({
      errorCategory: 'http_error',
      httpStatus: 504,
      cause: 'The request timed out',
    });
  });

  it('bounds cyclic causes', () => {
    const error = new Error('secret');
    error.cause = error;
    expect(classifyError(error).errorCategory).toBe('request_failed');
  });

  it('bounds multibyte causes to 4 KB in UTF-8 bytes without splitting characters', () => {
    const huge = '错'.repeat(4096);
    const described = describeToolError('Provider request', new Error(huge));
    expect(typeof described.cause).toBe('string');
    expect(Buffer.byteLength(described.cause!, 'utf8')).toBeLessThanOrEqual(4096);
    expect(described.cause).not.toContain('\uFFFD');

    const formatted = agentToolErrorResult({
      code: 'provider_failed',
      message: 'Provider failed.',
      cause: { message: huge },
    });
    expect(
      Buffer.byteLength(formatted.structuredContent.error.cause!.message, 'utf8'),
    ).toBeLessThanOrEqual(4096);
    expect(formatted.structuredContent.error.cause!.message).not.toContain('\uFFFD');
  });

  it('replaces local invalid header and URL-credentials error text even when flattened from TypeError', () => {
    const typeErr = new TypeError(
      'Headers.append: "Bearer sk-secret-123\ninjected" is an invalid header value.',
    );
    const stringifiedErr = new Error(
      'Headers.append: "Bearer sk-secret-456\ninjected" is an invalid header value.',
    );
    const urlCredErr = new Error(
      'Request cannot be constructed from a URL that includes credentials: https://alice:top-secret@example.com/v1',
    );
    for (const err of [typeErr, stringifiedErr]) {
      const described = describeToolError('Provider request', err);
      expect(described.cause).toContain('Invalid HTTP request header value');
      expect(described.cause).not.toContain('sk-secret');
    }
    const urlDescribed = describeToolError('Provider request', urlCredErr);
    expect(urlDescribed.cause).toContain('must not contain embedded username or password');
    expect(urlDescribed.cause).not.toContain('top-secret');

    const malformedUrlCredErr = new TypeError(
      'Failed to parse URL from https://alice:top-secret@bad host:99999/v1',
    );
    const malformedCredDescribed = describeToolError('Provider request', malformedUrlCredErr);
    expect(malformedCredDescribed.cause).toContain(
      'must not contain embedded username or password',
    );
    expect(malformedCredDescribed.cause).not.toContain('top-secret');

    const malformedPathAtErr = new TypeError(
      'Failed to parse URL from https://bad host/users/alice@example.com',
    );
    const malformedPathDescribed = describeToolError('Provider request', malformedPathAtErr);
    expect(malformedPathDescribed.cause).toBe(
      'Failed to parse URL from https://bad host/users/alice@example.com',
    );

    const prefixedConnCredErr = modelResponseError('Vision model request', {
      stopReason: 'error',
      errorMessage:
        'Connection error.: Request cannot be constructed from a URL that includes credentials: https://alice:top-secret@example.com/v1',
    });
    expect(prefixedConnCredErr.upstreamMessage).toContain(
      'must not contain embedded username or password',
    );
    expect(prefixedConnCredErr.upstreamMessage).not.toContain('top-secret');

    const prefixedConnMalformedErr = modelResponseError('Vision model request', {
      stopReason: 'error',
      errorMessage:
        'Connection error.: Failed to parse URL from https://alice:top-secret@bad host/v1',
    });
    expect(prefixedConnMalformedErr.upstreamMessage).toContain(
      'must not contain embedded username or password',
    );
    expect(prefixedConnMalformedErr.upstreamMessage).not.toContain('top-secret');

    const prefixedConnHeaderErr = modelResponseError('Vision model request', {
      stopReason: 'error',
      errorMessage:
        'Connection error.: Headers.append: "Bearer sk-secret-789\ninjected" is an invalid header value.',
    });
    expect(prefixedConnHeaderErr.upstreamMessage).toContain('Invalid HTTP request header value');
    expect(prefixedConnHeaderErr.upstreamMessage).not.toContain('sk-secret-789');
  });

  it('sanitizes >4 KB local invalid header errors before truncating and preserves upstream HTTP bodies', async () => {
    const hugeSecret = `sk-HTTP 401-${'a'.repeat(5000)}`;
    const hugeHeaderError = `Headers.append: "Bearer ${hugeSecret}\ninjected" is an invalid header value.`;

    const modelErr = modelResponseError('Model', {
      stopReason: 'error',
      errorMessage: hugeHeaderError,
    });
    expect(modelErr.upstreamMessage).toContain('Invalid HTTP request header value');
    expect(modelErr.upstreamMessage).not.toContain('sk-HTTP');
    expect(modelErr.upstreamMessage).not.toContain('aaaa');

    const directErr = describeToolError('Model', new Error(hugeHeaderError));
    expect(directErr.cause).toContain('Invalid HTTP request header value');
    expect(directErr.cause).not.toContain('sk-HTTP');

    const upstreamStatusErr = Object.assign(
      new Error('Headers.append: "upstream-token" is an invalid header value.'),
      { status: 400 },
    );
    const describedStatus = describeToolError('Provider request', upstreamStatusErr);
    expect(describedStatus.errorCategory).toBe('http_error');
    expect(describedStatus.httpStatus).toBe(400);
    expect(describedStatus.cause).toBe(
      'Headers.append: "upstream-token" is an invalid header value.',
    );

    const prefixedHttpErr = modelResponseError('Provider request', {
      stopReason: 'error',
      errorMessage: 'HTTP 400: Headers.append: "upstream-token" is an invalid header value.',
    });
    expect(prefixedHttpErr.errorCategory).toBe('http_error');
    expect(prefixedHttpErr.httpStatus).toBe(400);
    expect(prefixedHttpErr.upstreamMessage).toBe(
      'HTTP 400: Headers.append: "upstream-token" is an invalid header value.',
    );

    const capture = createModelErrorCapture();
    const fetchOpts = capture.fetchOptions(
      'openai-completions',
      async () =>
        new Response('Headers.append: "upstream-token" is an invalid header value.', {
          status: 400,
        }),
    );
    await fetchOpts.fetch!('https://example.com');
    const capturedHttpErr = capture.error('Model', {
      stopReason: 'error',
      errorMessage: 'Headers.append: "upstream-token" is an invalid header value.',
    });
    expect(capturedHttpErr.errorCategory).toBe('http_error');
    expect(capturedHttpErr.httpStatus).toBe(400);
    expect(capturedHttpErr.upstreamMessage).toBe(
      'Headers.append: "upstream-token" is an invalid header value.',
    );
  });

  it('preserves captured transport diagnostics and does not turn an aborted turn into network_error', async () => {
    const errors = createModelErrorCapture();
    const fetchOpts = errors.fetchOptions('openai-completions', async () => {
      throw new DOMException('socket read timed out after 5000ms', 'TimeoutError');
    });
    await expect(fetchOpts.fetch!('https://example.com')).rejects.toThrow('socket read timed out');
    const timeoutFailure = errors.error('Model', {
      stopReason: 'error',
      errorMessage: 'Request aborted',
    });
    expect(timeoutFailure.errorCategory).toBe('timeout');
    expect(timeoutFailure.upstreamMessage).toBe('socket read timed out after 5000ms');

    const unclassifiedOpts = errors.fetchOptions('openai-completions', async () => {
      throw new Error('TLS handshake failed: self-signed cert');
    });
    await expect(unclassifiedOpts.fetch!('https://example.com')).rejects.toThrow('TLS handshake');
    const unclassifiedFailure = errors.error('Model', {
      stopReason: 'error',
      errorMessage: 'fetch failed',
    });
    expect(unclassifiedFailure.errorCategory).toBe('request_failed');
    expect(unclassifiedFailure.upstreamMessage).toBe('TLS handshake failed: self-signed cert');

    const resetOpts = errors.fetchOptions('openai-completions', async () => {
      throw Object.assign(new Error('connection reset by peer'), { code: 'ECONNRESET' });
    });
    await expect(resetOpts.fetch!('https://example.com')).rejects.toThrow('connection reset');
    const abortedFailure = errors.error('Model', { stopReason: 'aborted' });
    expect(abortedFailure.errorCategory).toBe('cancelled');
    expect(abortedFailure.upstreamMessage).toBe('connection reset by peer');
  });
});
