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
