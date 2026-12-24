import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webDir = resolve(pkgRoot, 'web');
const outHtmlPath = resolve(pkgRoot, 'studio', 'index.html');
const outRoamPath = resolve(pkgRoot, 'roam', 'studio-bundle.js');

const cssText = readFileSync(resolve(webDir, 'styles.css'), 'utf-8');
const templateHtml = readFileSync(resolve(webDir, 'template.html'), 'utf-8');

const tsOrder = ['state.ts', 'api.ts', 'canvas.ts', 'timeline.ts', 'main.ts'];

function transpileWebModule(fileName) {
  const source = readFileSync(resolve(webDir, fileName), 'utf-8');
  const result = ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      removeComments: false,
    },
    reportDiagnostics: true,
  });
  if (result.diagnostics?.length) {
    const msg = result.diagnostics
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      .join('\n');
    throw new Error(`TypeScript transpile error in ${fileName}:\n${msg}`);
  }
  // Strip local ES module import/export syntax so the 5 modules share one IIFE scope
  return result.outputText
    .replace(/^\s*import\s[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '');
}

const jsText = tsOrder.map((name) => `// --- ${name} ---\n${transpileWebModule(name)}`).join('\n\n');

// Validate combined JS syntax at build time
new Function(jsText);

// Enforce zero inline style="..." attributes in template & JS strings (strict Pi Roam CSP)
const strippedCheck = `${templateHtml}\n${jsText}`.replace(/\/\*[\s\S]*?\*\//g, '');
const inlineStyleMatches = [...strippedCheck.matchAll(/\sstyle\s*=/gi)];
if (inlineStyleMatches.length > 0) {
  throw new Error(
    `Found ${inlineStyleMatches.length} inline style="..." attribute(s) in src/studio/web — move to styles.css or JS CSSOM for strict CSP.`,
  );
}

// 1. Write standalone studio/index.html for `/video-gen studio`
mkdirSync(dirname(outHtmlPath), { recursive: true });
const standaloneHtml = templateHtml
  .replace('<!-- __STUDIO_STYLE_SLOT__ -->', `<style>\n${cssText}\n</style>`)
  .replace('<!-- __STUDIO_SCRIPT_SLOT__ -->', `<script>\n${jsText}\n</script>`);
writeFileSync(outHtmlPath, standaloneHtml, 'utf-8');

// 2. Write CSP-safe roam/studio-bundle.js (pure HTML srcDoc + CSSStyleSheet + mount)
mkdirSync(dirname(outRoamPath), { recursive: true });
const cleanHtml = templateHtml
  .replace('<!-- __STUDIO_STYLE_SLOT__ -->', '')
  .replace('<!-- __STUDIO_SCRIPT_SLOT__ -->', '');

const roamBundle = `// Generated from src/studio/web/* by scripts/build-roam-bundle.mjs — do not edit by hand.
export const html = ${JSON.stringify(cleanHtml)};
const CSS_TEXT = ${JSON.stringify(cssText)};

export function mount(win, boot, apiFetch, setWorkspaceFn) {
  const doc = win.document;
  if (typeof win.CSSStyleSheet === "function" && "adoptedStyleSheets" in doc) {
    const sheet = new win.CSSStyleSheet();
    sheet.replaceSync(CSS_TEXT);
    doc.adoptedStyleSheets = [sheet];
  }
  win.__PI_STUDIO_BOOT__ = boot;
  win.__PI_STUDIO_MEDIA_ORIGIN__ = boot.mediaOrigin || "";
  if (setWorkspaceFn) win.__PI_STUDIO_SET_WORKSPACE__ = setWorkspaceFn;
  const window = win;
  const document = doc;
  const fetch = apiFetch;
  const setTimeout = win.setTimeout.bind(win);
  const clearTimeout = win.clearTimeout.bind(win);
  const setInterval = win.setInterval.bind(win);
  const clearInterval = win.clearInterval.bind(win);
  const requestAnimationFrame = win.requestAnimationFrame.bind(win);
  const cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
  (function () {
${jsText}
  })();
}
`;
writeFileSync(outRoamPath, roamBundle, 'utf-8');
console.log(
  `Built studio/index.html (${standaloneHtml.length} B) + roam/studio-bundle.js (${roamBundle.length} B)`,
);
