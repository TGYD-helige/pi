import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Chromium 146 requires the global offline field even when the rule carries it.
// Limit the workaround to Puppeteer's single catch-all rule in the MCP bundle.
export function withOfflineFlag(code) {
  return code.replace(
    /(send\("Network\.emulateNetworkConditionsByRule",\{)(matchedNetworkConditions:\[\{urlPattern:"",offline:([\w$#.]+\.offline),)/,
    '$1offline:$3,$2',
  );
}

const manifest = createRequire(import.meta.url).resolve('chrome-devtools-mcp/package.json');
const bundle = new URL('./out/Default/gen/src/third_party/browser.js', pathToFileURL(manifest)).href;
export function load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  if (url !== bundle) return result;
  return result.then ? result.then(patch) : patch(result);
}

function patch(result) {
  if (result.format !== 'module' || !result.source) return result;
  const code =
    typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
  return { ...result, source: withOfflineFlag(code) };
}
