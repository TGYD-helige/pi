import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TakeoverSubmission {
  recipient: string;
  receiptId: string;
  submittedAtMs: number;
}

export interface TakeoverFixture {
  url: string;
  runId: string;
  getReceiptCount: () => number;
  getSubmissions: () => readonly string[];
  getSubmissionRecords: () => readonly TakeoverSubmission[];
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
 * Tracks authoritative receipt counts, per-run receipt IDs, and submission
 * timestamps outside the model's context so duplicate or mismatched submissions
 * are caught independently of what the model reports.
 */
export async function startTakeoverFixture(): Promise<TakeoverFixture> {
  const runId = `R${randomBytes(3).toString('hex').toUpperCase()}`;
  const submissions: TakeoverSubmission[] = [];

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
        const receiptId = `${runId}-${1000 + submissions.length + 1}`;
        submissions.push({ recipient, receiptId, submittedAtMs: Date.now() });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Order Form — Submitted</title></head>
  <body>
    <h1>Order Form</h1>
    <p id="status">Receipt #${receiptId}: Submitted to ${escapeHtml(recipient)}</p>
    <p id="count">Total submissions: ${submissions.length}</p>
  </body>
</html>`);
      });
      return;
    }

    const latest = submissions.length > 0 ? submissions[submissions.length - 1]! : undefined;
    const statusHtml = latest
      ? `<p id="status">Receipt #${latest.receiptId}: Submitted to ${escapeHtml(latest.recipient)}</p>`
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
    runId,
    getReceiptCount: () => submissions.length,
    getSubmissions: () => submissions.map((s) => s.recipient),
    getSubmissionRecords: () => submissions.map((s) => ({ ...s })),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
