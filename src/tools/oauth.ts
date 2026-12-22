// Browser login for MCP servers (OAuth 2.1 with PKCE, as the MCP
// authorization spec asks): find the login server, register, open the
// browser, wait for the answer on this computer, keep the tokens.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { configDir } from '../session.ts';
import type { McpServerConfig } from '../types.ts';

interface Login {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  secretInBody?: boolean;
}

const LOGIN_TIMEOUT = 300_000;
const authFile = (): string => path.join(configDir(), 'mcp-auth.json');

function readLogins(): Record<string, Login> {
  try {
    return JSON.parse(fs.readFileSync(authFile(), 'utf8'));
  } catch {
    return {};
  }
}

function saveLogin(server: string, login?: Login): void {
  const logins = readLogins();
  if (login) logins[server] = login;
  else delete logins[server];
  fs.mkdirSync(configDir(), { recursive: true });
  // written aside first: a crash half way must not log you out everywhere
  const temporary = `${authFile()}.${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(logins, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, authFile());
}

export const hasLogin = (server: string): boolean => Boolean(readLogins()[server]);
export const forgetLogin = (server: string): void => saveLogin(server);

/** Tokens and codes only travel encrypted or within this computer. */
export function safeUrl(address: string): URL {
  const url = new URL(address);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error(`the address must start with https:// (${address})`);
  return url;
}

async function getJson(address: string | URL): Promise<any | undefined> {
  try {
    const response = await fetch(safeUrl(String(address)), { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (response.ok) return await response.json();
    await response.body?.cancel();
  } catch {
    /* not there: the caller tries the next place */
  }
  return undefined;
}

/** `name="value"` from a WWW-Authenticate header. */
const challengeValue = (challenge: string, name: string): string | undefined =>
  new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`, 'i').exec(challenge)?.[1];

export async function discover(server: string, challenge: string): Promise<{ metadata: any; resource: string; scope?: string }> {
  const { origin, pathname } = safeUrl(server);
  const tail = pathname === '/' ? '' : pathname.replace(/\/$/, '');
  const places = [
    challengeValue(challenge, 'resource_metadata'),
    `${origin}/.well-known/oauth-protected-resource${tail}`,
    `${origin}/.well-known/oauth-protected-resource`,
  ].filter((place, index, all): place is string => Boolean(place) && all.indexOf(place) === index);
  let about: any;
  for (const place of places) if ((about = await getJson(place))) break;
  if (about?.resource) {
    // a login meant for another server must not be used here
    const resource = new URL(about.resource);
    if (resource.origin !== origin || !`${pathname}/`.startsWith(resource.pathname.replace(/\/?$/, '/'))) {
      throw new Error(`the server says its login is for ${about.resource}, not for ${server}`);
    }
  }

  const issuer = String(about?.authorization_servers?.[0] || origin); // older servers are their own login server
  const at = safeUrl(issuer);
  const suffix = at.pathname === '/' ? '' : at.pathname.replace(/\/$/, '');
  let metadata: any;
  for (const place of [
    `${at.origin}/.well-known/oauth-authorization-server${suffix}`,
    `${at.origin}/.well-known/openid-configuration${suffix}`,
    ...(suffix ? [`${at.origin}${suffix}/.well-known/openid-configuration`] : []),
  ]) if ((metadata = await getJson(place))) break;
  if (!metadata?.authorization_endpoint || !metadata.token_endpoint) throw new Error('the server does not offer a browser login; it may need a token (--header)');
  if (String(metadata.issuer).replace(/\/$/, '') !== issuer.replace(/\/$/, '')) throw new Error(`login server ${issuer} calls itself ${metadata.issuer}`);
  if (!metadata.code_challenge_methods_supported?.includes('S256')) throw new Error('the login server does not support secure logins (PKCE)');

  let scope = challengeValue(challenge, 'scope') ?? about?.scopes_supported?.join(' ');
  if (scope && metadata.scopes_supported?.includes('offline_access') && !scope.split(' ').includes('offline_access')) scope += ' offline_access';
  return { metadata, resource: about?.resource || server, scope: scope || undefined };
}

async function register(metadata: any, redirectUri: string): Promise<{ clientId: string; clientSecret?: string; secretInBody?: boolean }> {
  if (!metadata.registration_endpoint) {
    throw new Error('this server wants apps to be registered by hand: create one on its website and add "oauth": {"clientId": "...", "callbackPort": 8976} to the server in settings.json');
  }
  const response = await fetch(safeUrl(metadata.registration_endpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Ardan CLI',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const reply: any = await response.json().catch(() => ({}));
  if (!response.ok || !reply.client_id) throw new Error(`the login server refused to register Ardan: ${reply.error_description || reply.error || `HTTP ${response.status}`}`);
  return { clientId: reply.client_id, clientSecret: reply.client_secret, secretInBody: reply.token_endpoint_auth_method === 'client_secret_post' };
}

async function requestToken(login: Omit<Login, 'accessToken'>, fields: Record<string, string>): Promise<Login> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const form = new URLSearchParams({ ...fields, client_id: login.clientId });
  if (login.clientSecret && login.secretInBody) form.set('client_secret', login.clientSecret);
  else if (login.clientSecret) headers.Authorization = `Basic ${Buffer.from([login.clientId, login.clientSecret].map(encodeURIComponent).join(':')).toString('base64')}`;
  const response = await fetch(safeUrl(login.tokenEndpoint), { method: 'POST', headers, body: form, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  const reply: any = await response.json().catch(() => ({}));
  if (!response.ok || !reply.access_token) throw new Error(reply.error_description || reply.error || `HTTP ${response.status}`);
  return {
    ...login,
    accessToken: reply.access_token,
    refreshToken: reply.refresh_token || login.refreshToken,
    expiresAt: reply.expires_in ? Date.now() + Number(reply.expires_in) * 1000 : undefined,
  };
}

/** Opens an address in the default browser, without a shell that could read it as a command. */
export function openBrowser(address: string): void {
  const { href } = safeUrl(address);
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', href]] as const
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [href]] as const;
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref(); // the address is printed too
}

const page = (title: string, text: string): string =>
  `<!doctype html><meta charset="utf-8"><title>Ardan</title><body style="background:#1b2127;color:#87ceeb;font:18px system-ui;display:grid;place-items:center;height:90vh"><div><h1>${title}</h1><p>${text}</p></div>`;

/**
 * Logs in to `server` with the browser and stores the result.
 * `show` gets the address, for when the browser does not open by itself.
 */
export async function login(
  server: string,
  challenge: string,
  options: { oauth?: McpServerConfig['oauth']; show: (address: string) => void; open?: (address: string) => void; signal?: AbortSignal },
): Promise<void> {
  const { metadata, resource, scope } = await discover(server, challenge);
  const state = crypto.randomBytes(24).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const answers = http.createServer();
  await new Promise<void>((resolve, reject) => answers.once('error', reject).listen(options.oauth?.callbackPort || 0, '127.0.0.1', resolve));
  try {
    const redirectUri = `http://127.0.0.1:${(answers.address() as AddressInfo).port}/callback`;
    const client = options.oauth?.clientId ? { clientId: options.oauth.clientId, clientSecret: options.oauth.clientSecret } : await register(metadata, redirectUri);

    const address = safeUrl(metadata.authorization_endpoint);
    for (const [name, value] of Object.entries({
      response_type: 'code', client_id: client.clientId, redirect_uri: redirectUri, state, resource, scope,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    })) if (value) address.searchParams.set(name, value);

    const code = await new Promise<string>((resolve, reject) => {
      const stop = (why: string) => () => reject(new Error(why));
      const timer = setTimeout(stop('nobody logged in within 5 minutes'), LOGIN_TIMEOUT);
      options.signal?.addEventListener('abort', stop('cancelled'), { once: true });
      if (options.signal?.aborted) stop('cancelled')();
      answers.on('request', (request, response) => {
        const { pathname, searchParams } = new URL(request.url || '/', redirectUri);
        response.setHeader('content-type', 'text/html; charset=utf-8');
        // anything on this computer can call this address: only the answer to our own question counts
        if (pathname !== '/callback' || searchParams.get('state') !== state) return void response.writeHead(404).end();
        clearTimeout(timer);
        const issuer = searchParams.get('iss');
        const received = searchParams.get('code');
        if (issuer && issuer !== metadata.issuer) reject(new Error('the answer came from another login server'));
        else if (!received) reject(new Error(searchParams.get('error_description') || searchParams.get('error') || 'the login was refused'));
        else {
          response.end(page('You are logged in', 'You can close this tab and go back to Ardan.'));
          return resolve(received);
        }
        response.end(page('Login failed', 'Go back to Ardan to see why.'));
      });
      options.show(address.href);
      (options.open || openBrowser)(address.href);
    });
    saveLogin(server, await requestToken(
      { ...client, tokenEndpoint: metadata.token_endpoint },
      { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, resource },
    ));
  } finally {
    answers.close();
    answers.closeIdleConnections();
  }
}

const refreshing = new Map<string, Promise<string | undefined>>();

/** The token for `server`, renewed when it has run out or when `rejected` was not accepted. */
export async function accessToken(server: string, rejected?: string): Promise<string | undefined> {
  const saved = readLogins()[server];
  if (!saved) return undefined;
  const expired = saved.expiresAt !== undefined && saved.expiresAt < Date.now() + 30_000;
  if (!expired && saved.accessToken !== rejected) return saved.accessToken;
  if (!saved.refreshToken) return undefined;
  // a refresh token works once, so requests at the same time share one renewal
  const running = refreshing.get(server) || requestToken(saved, { grant_type: 'refresh_token', refresh_token: saved.refreshToken, resource: server })
    .then((renewed) => {
      saveLogin(server, renewed);
      return renewed.accessToken;
    }, () => undefined)
    .finally(() => refreshing.delete(server));
  refreshing.set(server, running);
  return await running;
}
