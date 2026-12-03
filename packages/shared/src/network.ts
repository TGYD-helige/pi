import { lookup as nodeLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { SafeToolError, truncateUtf8Bytes, ValidationError } from './tool-errors.js';

export type DnsLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: DnsLookup = async (hostname) =>
  nodeLookup(hostname, { all: true, verbatim: true });
async function lookupWithSignal(
  lookup: DnsLookup,
  hostname: string,
  signal?: AbortSignal,
): ReturnType<DnsLookup> {
  if (!signal) return lookup(hostname);
  signal.throwIfAborted();
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([lookup(hostname), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const wellKnownNat64Addresses = new BlockList();
wellKnownNat64Addresses.addSubnet('64:ff9b::', 96, 'ipv6');
const globalIpv6Addresses = new BlockList();
globalIpv6Addresses.addSubnet('2000::', 3, 'ipv6');
const nonGlobalIpv6Addresses = new BlockList();
nonGlobalIpv6Addresses.addSubnet('2001::', 23, 'ipv6');
nonGlobalIpv6Addresses.addSubnet('2001:db8::', 32, 'ipv6');
nonGlobalIpv6Addresses.addSubnet('2002::', 16, 'ipv6');
nonGlobalIpv6Addresses.addSubnet('3fff::', 20, 'ipv6');
// IANA marks 2001::/23 non-global except for these more-specific allocations.
const globalIetfProtocolAddresses = new BlockList();
globalIetfProtocolAddresses.addAddress('2001:1::1', 'ipv6');
globalIetfProtocolAddresses.addAddress('2001:1::2', 'ipv6');
globalIetfProtocolAddresses.addAddress('2001:1::3', 'ipv6');
globalIetfProtocolAddresses.addSubnet('2001:3::', 32, 'ipv6');
globalIetfProtocolAddresses.addSubnet('2001:4:112::', 48, 'ipv6');
globalIetfProtocolAddresses.addSubnet('2001:20::', 28, 'ipv6');
globalIetfProtocolAddresses.addSubnet('2001:30::', 28, 'ipv6');

function isPublicIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part))) return false;
  const [a, b, c] = octets as [number, number, number, number];
  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  ) {
    return false;
  }
  return true;
}

function mappedIpv4(address: string): string | undefined {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (dotted) return dotted[1];
  const hex = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (!hex) return undefined;
  const value = Number.parseInt(hex[1]!, 16) * 65_536 + Number.parseInt(hex[2]!, 16);
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

function nat64Ipv4(address: string): string | undefined {
  if (!wellKnownNat64Addresses.check(address, 'ipv6')) return undefined;
  let canonical: string;
  try {
    canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const hex = /^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!hex) return undefined;
  const value = Number.parseInt(hex[1]!, 16) * 65_536 + Number.parseInt(hex[2]!, 16);
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

function isPublicIp(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(normalized);
  if (family === 4) return isPublicIpv4(normalized);
  if (family !== 6) return false;
  const embeddedIpv4 = mappedIpv4(normalized) ?? nat64Ipv4(normalized);
  if (embeddedIpv4) return isPublicIpv4(embeddedIpv4);
  if (!globalIpv6Addresses.check(normalized, 'ipv6')) return false;
  return (
    globalIetfProtocolAddresses.check(normalized, 'ipv6') ||
    !nonGlobalIpv6Addresses.check(normalized, 'ipv6')
  );
}

/**
 * Hosts the caller explicitly trusts (typically from user-configured provider
 * baseUrls). Matching is case-insensitive; an entry matches the host itself or
 * any subdomain (`example.com` covers `cdn.example.com`). A leading `*.` is
 * accepted and treated identically. Trusted hosts bypass only the public-IP
 * check — protocol / userinfo / localhost rules still apply.
 */
export type TrustedHosts = readonly string[];

function isTrustedHost(hostname: string, trustedHosts: TrustedHosts): boolean {
  if (trustedHosts.length === 0) return false;
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  for (const raw of trustedHosts) {
    const pattern = raw
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/^\*\./, '');
    if (!pattern) continue;
    if (lower === pattern || lower.endsWith(`.${pattern}`)) return true;
  }
  return false;
}

const PUBLIC_DESTINATION = 'Outbound URL must use a public HTTP(S) destination.';

/**
 * Extract the hostname from a configured baseUrl, returning undefined for
 * missing or malformed values. Used by extensions to build `trustedHosts`
 * from their provider settings.
 */
export function hostFromUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build a TrustedHosts list from configured URLs (provider baseUrls, or URLs
 * returned by a configured provider). Malformed values are skipped.
 */
export function trustedHostsFromUrls(...values: Array<string | undefined>): TrustedHosts {
  const hosts: string[] = [];
  for (const value of values) {
    const host = hostFromUrl(value);
    if (host) hosts.push(host);
  }
  return hosts;
}

/**
 * Parse an outbound URL once using Node's WHATWG parser and require every DNS
 * answer to be globally routable — unless the hostname matches `trustedHosts`,
 * in which case the public-IP check is skipped (the connection still pins the
 * first resolved address). Call this again for every redirect target.
 */
async function resolvePublicHttpUrl(
  value: string | URL,
  options: {
    lookup?: DnsLookup | undefined;
    trustedHosts?: TrustedHosts | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<{ url: URL; addresses: Array<{ address: string; family: number }> }> {
  options.signal?.throwIfAborted();
  const lookup = options.lookup ?? defaultLookup;
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value) : new URL(value);
  } catch {
    throw new ValidationError(PUBLIC_DESTINATION);
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    !url.hostname ||
    url.hostname === 'localhost' ||
    url.hostname.endsWith('.localhost')
  ) {
    throw new ValidationError(PUBLIC_DESTINATION);
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await lookupWithSignal(lookup, hostname, options.signal).catch((error) => {
        options.signal?.throwIfAborted();
        throw new SafeToolError(
          'Resolve outbound host',
          error,
          'DNS resolution failed. Check DNS/connectivity before retrying; this is not a public-destination policy rejection.',
        );
      });
  if (addresses.length === 0) {
    throw new SafeToolError(
      'Resolve outbound host',
      Object.assign(new Error(), { code: 'ENOTFOUND' }),
      'The host could not be resolved. Check DNS/connectivity before retrying.',
    );
  }
  if (!isTrustedHost(hostname, options.trustedHosts ?? [])) {
    const nonPublic = addresses.filter(({ address }) => !isPublicIp(address));
    if (nonPublic.length > 0) {
      const list = nonPublic
        .slice(0, 4)
        .map(({ address }) => (isIP(address) ? address : '<invalid address>'))
        .join(', ');
      throw new ValidationError(
        `${PUBLIC_DESTINATION} Host "${hostname.slice(0, 253)}" resolved to non-public address ${list}. If this host is reached via a trusted proxy (e.g. fake-ip DNS), pass it via trustedHosts.`,
      );
    }
  }
  return { url, addresses };
}

export async function assertPublicHttpUrl(
  value: string | URL,
  options: {
    lookup?: DnsLookup | undefined;
    trustedHosts?: TrustedHosts | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<URL> {
  return (await resolvePublicHttpUrl(value, options)).url;
}

export async function safeFetch(
  value: string | URL,
  init: RequestInit = {},
  options: {
    lookup?: DnsLookup | undefined;
    maxRedirects?: number | undefined;
    trustedHosts?: TrustedHosts | undefined;
  } = {},
): Promise<Response> {
  const lookup = options.lookup ?? defaultLookup;
  const maxRedirects = options.maxRedirects ?? 5;
  const trustedHosts = options.trustedHosts;
  let resolved = await resolvePublicHttpUrl(value, {
    lookup,
    trustedHosts,
    signal: init.signal ?? undefined,
  });

  for (let redirects = 0; ; redirects++) {
    const response = await pinnedFetch(resolved.url, resolved.addresses[0]!, init);
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    if (!location || redirects >= maxRedirects) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Outbound request exceeded the redirect limit.');
    }
    const next = new URL(location, resolved.url);
    await response.body?.cancel().catch(() => {});
    resolved = await resolvePublicHttpUrl(next, {
      lookup,
      trustedHosts,
      signal: init.signal ?? undefined,
    });
  }
}

async function pinnedFetch(
  url: URL,
  target: { address: string; family: number },
  init: RequestInit,
): Promise<Response> {
  const method = init.method?.toUpperCase() ?? 'GET';
  if ((method === 'GET' || method === 'HEAD') && init.body) {
    throw new Error(`${method} outbound requests cannot include a body.`);
  }
  if (
    init.body !== undefined &&
    init.body !== null &&
    typeof init.body !== 'string' &&
    !(init.body instanceof Uint8Array)
  ) {
    throw new Error('Safe outbound fetch requires a replayable string or byte body.');
  }

  return new Promise<Response>((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method,
        headers,
        signal: init.signal ?? undefined,
        family: target.family,
        lookup(_hostname, _options, callback) {
          callback(null, target.address, target.family);
        },
      },
      (incoming) => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, item);
          } else if (value !== undefined) {
            responseHeaders.set(name, value);
          }
        }
        const body =
          method === 'HEAD' || incoming.statusCode === 204 || incoming.statusCode === 304
            ? null
            : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
        resolve(
          new Response(body, {
            status: incoming.statusCode ?? 500,
            statusText: incoming.statusMessage ?? '',
            headers: responseHeaders,
          }),
        );
      },
    );
    request.once('error', reject);
    request.end(init.body ?? undefined);
  });
}

async function readLimitedResponse(
  response: Response,
  maxBytes: number,
  allowPartial: boolean,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const contentLength = Number(response.headers.get('content-length'));
  if (!allowPartial && Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Remote response exceeds the size ceiling.');
  }
  if (!response.body) return { bytes: new Uint8Array(), truncated: false };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        await reader.cancel();
        if (!allowPartial) throw new Error('Remote response exceeds the size ceiling.');
        chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        break;
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: result, truncated };
}

export async function readResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  return (await readLimitedResponse(response, maxBytes, false)).bytes;
}

/** Text consumers may retain a bounded prefix while explicitly reporting incompleteness. */
export function readResponsePrefix(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  return readLimitedResponse(response, maxBytes, true);
}

/** Read a bounded text excerpt from an HTTP error response body without throwing or stalling. */
export async function readErrorBodyText(
  response: Response,
  maxBytes = 4096,
  timeoutMs = 500,
): Promise<string | undefined> {
  const excerpt = await readErrorBodyExcerpt(response, maxBytes, timeoutMs);
  return excerpt.text?.trim() || undefined;
}

/** Return an untrimmed bounded excerpt and report whether the byte budget cut the body. */
export async function readErrorBodyExcerpt(
  response: Response,
  maxBytes = 4096,
  timeoutMs = 500,
): Promise<{ text: string | undefined; truncated: boolean }> {
  if (!response.body) {
    try {
      const body = await response.text();
      const text = truncateUtf8Bytes(body, maxBytes);
      return { text: text || undefined, truncated: text !== body };
    } catch {
      return { text: undefined, truncated: false };
    }
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  let truncated = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    reader = response.body.getReader();
    const activeReader = reader;
    const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        void activeReader.cancel().catch(() => {});
        resolve({ done: true, value: undefined });
      }, timeoutMs);
      timer.unref?.();
    });

    for (;;) {
      const result = await Promise.race([activeReader.read(), timeoutPromise]);
      if (timedOut || result.done) break;
      const value = result.value;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        void activeReader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    void reader?.cancel().catch(() => {});
  } finally {
    if (timer) clearTimeout(timer);
    reader?.releaseLock();
  }

  if (total === 0) return { text: undefined, truncated };
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes, { stream: true });
  return { text: text || undefined, truncated };
}
