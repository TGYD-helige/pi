import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const parent = read(fileURLToPath(new URL('../../package.json', import.meta.url)));
const plugin = read(fileURLToPath(new URL('../dist/plugin.json', import.meta.url)));
const host = read(fileURLToPath(new URL('../dist/package.json', import.meta.url)));

assert.equal(plugin.version, parent.version);
assert.equal(host.version, parent.version);
assert.equal(plugin.name, 'amaster.video-studio');
console.log(`Roam manifests follow pi-video-gen ${parent.version}`);
