import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startTestNet, startTestServer, stopServers, type TestServer } from './support.js';

// The server hands out the built site next to the API.
describe('the site', () => {
  let outer: string;
  let server: TestServer;

  // `fetch` tidies up a path before sending it; these requests must arrive as written.
  const get = (urlPath: string) =>
    new Promise<{ status: number; type: string; policy: string | undefined; body: string }>((resolve, reject) => {
      const req = request(`${server.url}`, { path: urlPath, method: 'GET' }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), policy: res.headers['content-security-policy'] as string | undefined, body }),
        );
      });
      req.on('error', reject);
      req.end();
    });

  beforeAll(() => {
    outer = mkdtempSync(path.join(tmpdir(), 'effectors-site-test-'));
    mkdirSync(path.join(outer, 'site', 'assets'), { recursive: true });
    writeFileSync(path.join(outer, 'site', 'index.html'), '<title>the site</title>');
    writeFileSync(path.join(outer, 'site', 'assets', 'app.js'), 'console.log("app")');
    // Next to the site folder, not in it.
    writeFileSync(path.join(outer, 'secret.txt'), 'the wallet key');
  });

  afterAll(() => rmSync(outer, { recursive: true, force: true }));
  afterEach(stopServers);

  const start = async () => {
    server = await startTestServer(await startTestNet(), { siteDir: path.join(outer, 'site') });
  };

  it('serves the page, its files, and the page again for any path the site routes itself', async () => {
    await start();

    expect(await get('/')).toMatchObject({ status: 200, type: 'text/html; charset=utf-8', body: '<title>the site</title>' });
    expect(await get('/assets/app.js')).toMatchObject({ status: 200, type: 'text/javascript; charset=utf-8' });
    expect(await get('/tasks/abc')).toMatchObject({ status: 200, body: '<title>the site</title>' });
    expect((await get('/assets/missing.js')).status).toBe(404);
  });

  it('lets a page load nothing from elsewhere, and be framed by nobody', async () => {
    await start();

    const policy = (await get('/')).policy as string;
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect((await get('/assets/app.js')).policy).toBeUndefined();
  });

  it('keeps the API apart from the site', async () => {
    await start();

    expect(await get('/api/nothing')).toMatchObject({ status: 404, type: 'application/json' });
    expect((await get('/api/config')).type).toBe('application/json');
  });

  it.each([
    '/../secret.txt',
    '/assets/../../secret.txt',
    '/%2e%2e/secret.txt',
    '/..%2fsecret.txt',
    '/assets/..%2f..%2fsecret.txt',
    '/%2e%2e%5csecret.txt',
    '//secret.txt',
  ])('never reads outside its folder: %s', async (urlPath) => {
    await start();

    const answer = await get(urlPath);

    expect(answer.body).not.toContain('the wallet key');
    expect([200, 400, 404]).toContain(answer.status);
  });

  it('serves no site when it has no folder for one', async () => {
    server = await startTestServer(await startTestNet());

    expect((await get('/')).status).toBe(404);
  });
});
