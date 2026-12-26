import { buildWorker } from "../../../shared/roam/build.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const parent = JSON.parse(readFileSync(join(root, "..", "package.json"), "utf8"));
if (typeof parent.version !== "string" || !parent.version) {
  throw new Error("pi-video-gen has no version");
}

for (const name of ["package.json", "plugin.json"]) {
  const file = join(root, "dist", name);
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.version = parent.version;
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

// Resolve native dependencies from the user installation only, never the session project.
await buildWorker(root, {
  banner: {
    js: `import {createRequire as mediaRequire} from 'node:module';
import {homedir as mediaHome} from 'node:os';
import {join as mediaJoin} from 'node:path';
const mediaEntry=mediaJoin(mediaHome(),'.pi','agent','npm','node_modules','@amaster.ai','pi-video-gen','package.json');
const loadMedia=mediaRequire(mediaEntry);`,
  },
  define: { "import.meta.url": "mediaEntry" },
  plugins: [
    {
      name: "optional-media",
      setup(build) {
        build.onResolve({ filter: /^(sharp|msedge-tts)$/ }, ({ path }) => ({
          path,
          namespace: "optional-media",
        }));
        build.onLoad({ filter: /.*/, namespace: "optional-media" }, ({ path }) => ({
          contents:
            path === "sharp"
              ? 'export default (...args)=>loadMedia("sharp")(...args)'
              : 'export class MsEdgeTTS {constructor(){return new (loadMedia("msedge-tts").MsEdgeTTS)()}};export const OUTPUT_FORMAT={get AUDIO_24KHZ_48KBITRATE_MONO_MP3(){return loadMedia("msedge-tts").OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3}};',
        }));
      },
    },
  ],
});
