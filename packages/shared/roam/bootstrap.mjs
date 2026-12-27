// One bundled module and one JSON argument arrive on stdin. EOF requests cancellation.
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin });
const controller = new AbortController();
input.once('close', () => controller.abort());
input.once('line', async (line) => {
  let receive;
  input.on('line', (command) => {
    if (command !== 'timeout' && receive) receive(JSON.parse(command));
    if (command === 'timeout')
      controller.abort(new DOMException('Media deadline exceeded', 'TimeoutError'));
  });
  const [source, args, catalog] = JSON.parse(line);
  // Only model metadata crosses to the machine. Roam owns provider credentials.
  const images = (catalog) =>
    catalog?.error
      ? catalog
      : catalog?.length
        ? {
            findOfType: (_type, provider, id) =>
              catalog.find((m) => m.provider === provider && m.id === id),
            generateImages(model, context, { signal, size, aspectRatio }) {
              return new Promise((resolve, reject) => {
                signal.throwIfAborted();
                const request = JSON.stringify({
                  provider: model.provider,
                  id: model.id,
                  context,
                  size,
                  aspectRatio,
                });
                if (Buffer.byteLength(request) > 48 * 1024 * 1024)
                  throw Error('Image request exceeds the transport limit');
                const abort = () => reject(signal.reason);
                receive = (result) => {
                  signal.removeEventListener('abort', abort);
                  resolve(result);
                };
                signal.addEventListener('abort', abort, { once: true });
                process.stdout.write('@' + request + '\n');
              });
            },
          }
        : undefined;
  const { main } = await import(
    'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
  );
  try {
    controller.signal.throwIfAborted();
    const loadImages = () =>
      new Promise((resolve, reject) => {
        const abort = () => reject(controller.signal.reason);
        controller.signal.throwIfAborted();
        controller.signal.addEventListener('abort', abort, { once: true });
        receive = (result) => {
          controller.signal.removeEventListener('abort', abort);
          resolve(images(result));
        };
        process.stdout.write('?');
      });
    await main(args, controller.signal, catalog === 'lazy' ? loadImages : images(catalog));
  } finally {
    input.close();
    process.stdin.destroy();
  }
});
