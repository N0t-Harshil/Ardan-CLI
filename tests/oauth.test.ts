// Browser login for MCP servers, against a login server that checks what it is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { accessToken, forgetLogin, login, safeUrl } from '../src/tools/oauth.ts';
import { McpServer } from '../src/tools/mcp.ts';

process.env.ARDAN_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ardan-oauth-'));

test('MCP browser login: discover, register, log in, renew, and refuse forged answers', { timeout: 20_000 }, async () => {
  let base = '';
  let issuer = '';
  let valid = '';
  let challenge = '';
  let redirectUri = '';
  let refreshes = 0;
  const tokens = () => (valid = `token-${crypto.randomUUID()}`);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const json = (value: object, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      const form = new URLSearchParams(body);
      switch (req.url) {
        case '/.well-known/oauth-protected-resource/mcp':
          return json({ resource: `${base}/mcp`, authorization_servers: [issuer], scopes_supported: ['read'] });
        case '/.well-known/oauth-authorization-server/tenant':
          return json({ issuer: `${base}/tenant`, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ['S256'], scopes_supported: ['read', 'offline_access'] });
        case '/register':
          redirectUri = JSON.parse(body).redirect_uris[0];
          return json({ client_id: 'c1' }, 201);
        case '/token': {
          if (form.get('client_id') !== 'c1' || form.get('resource') !== `${base}/mcp`) return json({ error: 'invalid_client' }, 400);
          if (form.get('grant_type') === 'refresh_token') {
            if (form.get('refresh_token') !== `r${refreshes}`) return json({ error: 'invalid_grant' }, 400);
            return json({ access_token: tokens(), refresh_token: `r${++refreshes}`, expires_in: 3600 });
          }
          const proof = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
          if (form.get('code') !== 'CODE' || proof !== challenge || form.get('redirect_uri') !== redirectUri) return json({ error: 'invalid_grant' }, 400);
          return json({ access_token: tokens(), refresh_token: 'r0', expires_in: 3600 });
        }
        case '/mcp': {
          if (req.headers.authorization !== `Bearer ${valid}`) return void res.writeHead(401, { 'www-authenticate': 'Bearer error="invalid_token"' }).end();
          const { id, method } = JSON.parse(body || '{}');
          return json({ jsonrpc: '2.0', id, result: method === 'tools/list' ? { tools: [{ name: 'hi' }] } : { protocolVersion: '2025-11-25' } });
        }
        default:
          return void res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  issuer = `${base}/tenant`;
  const url = `${base}/mcp`;
  /** Plays the person: answers the login page the way `change` says. */
  const browser = (change: (answer: URLSearchParams) => void = () => undefined) => async (address: string) => {
    const asked = new URL(address).searchParams;
    challenge = asked.get('code_challenge') || '';
    assert.equal(asked.get('scope'), 'read offline_access');
    const forged = await fetch(`${asked.get('redirect_uri')}?code=EVIL&state=guess`);
    assert.equal(forged.status, 404, 'an answer nobody asked for is ignored');
    const answer = new URLSearchParams({ code: 'CODE', state: asked.get('state')!, iss: issuer });
    change(answer);
    await (await fetch(`${asked.get('redirect_uri')}?${answer}`)).text();
  };
  const run = (open: (address: string) => void) => login(url, '', { show: () => undefined, open });
  try {
    const mcp = new McpServer('m', { url });
    await assert.rejects(mcp.connect(), /needs a login: \/mcp login m/);
    assert.match(mcp.loginChallenge || '', /invalid_token/);

    await assert.rejects(run(browser((answer) => answer.set('iss', 'https://evil.example'))), /another login server/);
    await assert.rejects(run(browser((answer) => { answer.delete('code'); answer.set('error', 'access_denied'); })), /access_denied/);
    assert.equal(await accessToken(url), undefined, 'failed logins store nothing');

    await run(browser());
    assert.deepEqual((await mcp.connect()).map((tool) => tool.name), ['hi']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(process.env.ARDAN_CONFIG_DIR!, 'mcp-auth.json')).mode & 0o777, 0o600);

    valid = 'something else'; // the server no longer accepts the token
    assert.deepEqual(await Promise.all([mcp.request('tools/list', {}), mcp.request('tools/list', {})]).then((all) => all.map((reply) => reply.result.tools.length)), [1, 1]);
    assert.equal(refreshes, 1, 'renewed once for both');

    forgetLogin(url);
    await assert.rejects(new McpServer('m', { url }).connect(), /needs a login/);

    issuer = `${base}/other`;
    await assert.rejects(run(() => assert.fail('must not open')), /does not offer a browser login/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('addresses for logins must be encrypted and real web addresses', () => {
  assert.throws(() => safeUrl('http://example.com'), /https/);
  assert.throws(() => safeUrl('file:///c:/windows/system32/calc.exe'), /https/);
  assert.throws(() => safeUrl('ms-settings:about'), /https/);
  assert.equal(safeUrl('http://localhost:1/x').port, '1');
});
