import { serveToolSwitches } from '@earendil-works/pi-roam/v1/server/harness';
import { switchesValue } from '@earendil-works/pi-roam/v1/harness';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pluginFile } from '@earendil-works/chord/plugins';
import { defineFacet } from '@earendil-works/pi-roam/v1';
import { admitOwner, Http } from '@earendil-works/pi-roam/v1/server';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import { Editor, frame, studio, Tools, names } from './plugin.ts';

const file = pluginFile('editor.html');
// HyperFrames adds this constant before our nonce-bearing scripts in srcdoc.
const shaderConfig = createHash('sha256')
  .update('window.__HF_SHADER_LOADING="none";')
  .digest('base64');
const switches = studio.thingValue(Tools, 'switches', switchesValue(names));
export default defineFacet((host, self) => {
  serveToolSwitches(host, Tools, names, switches);
  host.serve(
    Editor,
    (_params, principal, _admitted, scope) => {
      const auth = scope.get(SignIns, {});
      return {
        async open(_args, ctx) {
          if (principal.kind !== 'person' || !principal.signIn)
            throw new Error('Owner sign-in required');
          return (await auth.urlToken({ signIn: principal.signIn, path: frame }, ctx)).url;
        },
      };
    },
    { admit: admitOwner, untraced: true },
  );
  self.contribute(Http, {
    routes: {
      [`GET ${frame}`]: {
        async handler(_request, ctx) {
          const access = await ctx.get(Editor, {});
          try {
            const body = await readFile(file, {
              encoding: 'utf8',
              signal: ctx.abortSignal,
            });
            const nonce = randomBytes(18).toString('base64');
            return {
              kind: 'html',
              body: body.replace('<script>', `<script nonce="${nonce}">`),
              headers: {
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
                'X-Frame-Options': 'SAMEORIGIN',
                'Content-Security-Policy': `default-src 'none'; frame-ancestors 'self'; script-src 'nonce-${nonce}' 'sha256-${shaderConfig}'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src data: blob:; frame-src 'self' blob:; base-uri 'none'; form-action 'none'`,
              },
            };
          } finally {
            access.release();
          }
        },
      },
    },
  });
});
