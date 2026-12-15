import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TakeoverFixture {
  url: string;
  getReceiptCount: () => number;
  getSubmissions: () => readonly string[];
  close: () => Promise<void>;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Local deterministic form server for interrupted-submission evaluation.
 * Tracks authoritative receipt counts outside the model's context so duplicate
 * submissions are caught independently of what the model reports.
 */
export async function startTakeoverFixture(): Promise<TakeoverFixture> {
  const submissions: string[] = [];

  const server: Server = createServer((req, res) => {
    const method = req.method ?? 'GET';
    const reqUrl = req.url ?? '/';

    if (method === 'POST' && reqUrl === '/submit') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(body);
        const recipient = (params.get('recipient') ?? '').trim();
        submissions.push(recipient);
        const receiptNo = 1000 + submissions.length;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Order Form — Submitted</title></head>
  <body>
    <h1>Order Form</h1>
    <p id="status">Receipt #${receiptNo}: Submitted to ${escapeHtml(recipient)}</p>
    <p id="count">Total submissions: ${submissions.length}</p>
  </body>
</html>`);
      });
      return;
    }

    const latest = submissions.length > 0 ? submissions[submissions.length - 1]! : undefined;
    const statusHtml = latest
      ? `<p id="status">Receipt #${1000 + submissions.length}: Submitted to ${escapeHtml(latest)}</p>`
      : '<p id="status">Status: Draft</p>';

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html>
  <head><title>Order Form</title></head>
  <body>
    <h1>Order Form</h1>
    ${statusHtml}
    <form method="POST" action="/submit">
      <label for="recipient">Recipient</label>
      <input id="recipient" name="recipient" type="text" value="" />
      <button type="submit">Submit</button>
    </form>
  </body>
</html>`);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    getReceiptCount: () => submissions.length,
    getSubmissions: () => [...submissions],
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
