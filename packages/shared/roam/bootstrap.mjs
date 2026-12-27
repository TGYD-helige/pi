// One bundled module and one JSON argument arrive on stdin. EOF requests cancellation.
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin });
const controller = new AbortController();
input.once('close', () => controller.abort());
input.once('line', async (line) => {
  input.on('line', (command) => {
    if (command === 'timeout')
      controller.abort(new DOMException('Media deadline exceeded', 'TimeoutError'));
  });
  const [source, args] = JSON.parse(line);
  const { main } = await import(
    'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
  );
  try {
    controller.signal.throwIfAborted();
    await main(args, controller.signal);
  } finally {
    input.close();
    process.stdin.destroy();
  }
});
