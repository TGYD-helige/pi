import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

// Resolve optional native dependencies from the machine's user installation,
// never from the selected project or a path supplied by the server.
const input = createInterface({ input: process.stdin, terminal: false });
const lines = input[Symbol.asyncIterator]();
// A daemon can lose the process acknowledgement. Retire the unclaimed
// bootstrap even if the worker never received a handle to close it.
const unclaimed = setTimeout(() => process.exit(1), 30000);
process.stdout.write('{"ready":true}\n');
const start = JSON.parse((await lines.next()).value);
const { key } = start;
clearTimeout(unclaimed);
let files = JSON.parse(gunzipSync(Buffer.from(start.source, 'base64')).toString());
delete start.source;
const base = join(homedir(), '.pi', 'roam-packages');
await mkdir(base, { recursive: true, mode: 0o700 });
const dir = await mkdtemp(join(base, '.run-'));
try {
  const folder = join(dir, 'dist', 'roam');
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ type: 'module', version: files.version }),
  );
  for (const name of ['feature.js', 'runtime.js', 'session-worker.js']) {
    if (files[name]) await writeFile(join(folder, name), files[name]);
  }
  for (const [parts, data] of files.skills ?? []) {
    if (
      !parts.length ||
      parts.some((part) => !part || part === '.' || part === '..' || /[\\/:]/.test(part))
    )
      throw Error('Invalid bundled skill path');
    const file = parts.pop();
    const path = join(dir, 'skills', ...parts);
    await mkdir(path, { recursive: true, mode: 0o700 });
    await writeFile(join(path, file), Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 });
  }
  // Drop the decoded bundle before entering the long-lived request loop.
  files = undefined;
  const { run } = await import(pathToFileURL(join(folder, 'runtime.js')).href);
  // pi-env may kill the whole process group on disconnect, bypassing finally.
  // Remove the loaded code now. Retain only files needed by lazy dependencies.
  await Promise.all(['feature.js', 'runtime.js'].map((name) => rm(join(folder, name))));
  await run(lines, key, start);
} finally {
  input.close();
  await rm(dir, { recursive: true, force: true });
}
