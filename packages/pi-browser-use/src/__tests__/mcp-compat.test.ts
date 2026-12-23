import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const { withOfflineFlag, load } = await import(
  new URL('../../compat/loader.mjs', import.meta.url).href
);

describe('Chromium 146 network emulation', () => {
  it('copies the actual MCP bundle’s offline state into the global field', async () => {
    const manifest = createRequire(import.meta.url).resolve('chrome-devtools-mcp/package.json');
    const url = new URL('./out/Default/gen/src/third_party/browser.js', pathToFileURL(manifest));
    const original = { format: 'module', source: readFileSync(url) };
    const patched = await load(url.href, {}, async () => original);
    expect(patched.source).toMatch(
      /send\("Network\.emulateNetworkConditionsByRule",\{offline:([\w$#.]+\.offline),matchedNetworkConditions:\[\{urlPattern:"",offline:\1,/,
    );
    expect(withOfflineFlag(patched.source)).toBe(patched.source);
    expect(load('file:///another.js', {}, () => original)).toBe(original);
  });
  it('leaves explicit offline and unrelated commands intact', () => {
    const code =
      'send("Network.emulateNetworkConditionsByRule",{offline:true,matchedNetworkConditions:[]})';
    expect(withOfflineFlag(code)).toBe(code);
  });
});
