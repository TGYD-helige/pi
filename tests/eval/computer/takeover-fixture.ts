import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TakeoverSubmission {
  recipient: string;
  receiptId: string;
  submittedAtMs: number;
}

export interface TakeoverFixture {
  url: string;
  title: string;
  runId: string;
  getSubmissions: () => readonly TakeoverSubmission[];
  close: () => Promise<void>;
}

const escapeHtml = (v: string) =>
  v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Local form server that records per-run receipt IDs and POST timestamps outside model context. */
export async function startTakeoverFixture(): Promise<TakeoverFixture> {
  // Keep this title stable across POST, independent of the hidden receipt ID.
  const title = `Order Form ${randomBytes(6).toString('hex')}`;
  const runId = `R${randomBytes(3).toString('hex').toUpperCase()}`;
  const submissions: TakeoverSubmission[] = [];

  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/submit') {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let tooLarge = false;
      req.on('data', (c: Buffer) => {
        bytes += c.length;
        if (bytes > 4096) {
          tooLarge = true;
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (tooLarge) {
          res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Payload too large');
          return;
        }
        const recipient = (new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('recipient') ?? '').trim();
        const receiptId = `${runId}-${1001 + submissions.length}`;
        submissions.push({ recipient, receiptId, submittedAtMs: Date.now() });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><head><title>${title}</title></head><body><h1>Order Form</h1><p id="status">Receipt #${receiptId}: Submitted to ${escapeHtml(recipient)}</p><p id="count">Total submissions: ${submissions.length}</p></body></html>`,
        );
      });
      return;
    }

    const latest = submissions.at(-1);
    const status = latest
      ? `Receipt #${latest.receiptId}: Submitted to ${escapeHtml(latest.recipient)}`
      : 'Status: Draft';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><head><title>${title}</title></head><body><h1>Order Form</h1><p id="status">${status}</p><form method="POST" action="/submit"><label for="recipient">Recipient</label><input id="recipient" name="recipient" type="text" value="" /><button type="submit">Submit</button></form></body></html>`,
    );
  });

  server.requestTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  return {
    title,
    url: `http://127.0.0.1:${port}/`,
    runId,
    getSubmissions: () => submissions.map((s) => ({ ...s })),
    close: () =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          server.closeAllConnections?.();
        }, 5_000);
        timer.unref();
        server.close((e) => {
          clearTimeout(timer);
          if (e) reject(e);
          else resolve();
        });
      }),
  };
}
