// t3d's standing grant: an MCP token the user approves on T3 Code's own consent page (OAuth code
// flow with PKCE, loopback redirect), so it can carry the full-access ceiling that tokens from
// `t3 auth session issue` never get. T3 issues it for 30 days without refresh; `herd t3 auth` again
// renews it. Only interrupt uses it.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const GRANT = process.env.T3D_GRANT ?? join(homedir(), '.config/t3d/grant.json');
const SCOPE = 'orchestration:read orchestration:operate';
const CONSENT_MS = 5 * 60 * 1000;
const RENEW_DAYS = 3;

const base64url = (bytes) => Buffer.from(bytes).toString('base64url');

/** The claims in a T3 token (`payload.signature`), or `{}` when it doesn't decode. */
export function claimsOf(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

/** The saved grant for `origin` while it is still valid, else null. */
export function savedGrant(origin, now = Date.now(), path = GRANT) {
  if (!existsSync(path)) {
    return null;
  }

  try {
    const grant = JSON.parse(readFileSync(path, 'utf8'));
    const live = grant.origin === origin && Date.parse(grant.expiresAt) > now;

    return live ? grant : null;
  } catch {
    return null;
  }
}

/** One line on the saved grant: its ceiling and when it ends, with a nudge near the end. */
export function grantStatus(origin, now = Date.now(), path = GRANT) {
  const grant = savedGrant(origin, now, path);

  if (!grant) {
    return 'no t3d grant; `herd t3 auth` asks T3 Code for one';
  }

  const days = Math.floor((Date.parse(grant.expiresAt) - now) / 86400000);
  const renew = days < RENEW_DAYS ? '; renew with `herd t3 auth`' : '';

  return `t3d grant: ${grant.access}, ${days} days left${renew}`;
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(`${url}: ${json.error_description ?? json.error ?? response.status}`);
  }

  return json;
}

async function postForm(url, fields) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
  const json = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(`token exchange: ${json.error_description ?? json.error ?? response.status}`);
  }

  return json;
}

// Listens on an ephemeral loopback port for the consent page's redirect.
function loopback() {
  const server = createServer();
  let settle;
  const callback = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });

  server.on('request', (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');

    if (url.pathname !== '/callback') {
      response.writeHead(404).end();

      return;
    }

    const ok = url.searchParams.has('code');

    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(
      ok ? 't3d is signed in to T3 Code. You can close this tab.' : 't3d sign-in failed.'
    );
    settle.resolve(url.searchParams);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();

      resolve({ server, redirectUri: `http://127.0.0.1:${port}/callback`, callback });
    });
  });
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 60000} min`)), ms);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs the consent flow: registers t3d, opens T3's consent page in the browser, waits for the
 * redirect, exchanges the code and saves the token. `say` reports progress lines.
 */
export async function signIn(origin, say = console.log) {
  const meta = await fetch(`${origin}/.well-known/oauth-authorization-server`).then((r) =>
    r.json()
  );
  const resource = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)
    .then((r) => r.json())
    .then((r) => r.resource);
  const { server, redirectUri, callback } = await loopback();

  try {
    const client = await postJson(meta.registration_endpoint, {
      client_name: 't3d',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    const verifier = base64url(randomBytes(48));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    const state = base64url(randomBytes(16));
    const authorize = new URL(meta.authorization_endpoint);

    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: SCOPE,
      resource,
    }).toString();

    say(`Approve t3d in T3 Code's page (choose full access): ${authorize}`);
    say('If it asks for a pairing code, run `t3 pair` and enter the code it prints.');
    execFileSync('open', [authorize.toString()]);

    const params = await withTimeout(callback, CONSENT_MS, 'approval');

    if (params.get('state') !== state) {
      throw new Error('the redirect carried a different state; start again');
    }

    if (!params.has('code')) {
      throw new Error(
        `T3 Code said ${params.get('error') ?? 'no'}: ${params.get('error_description') ?? ''}`
      );
    }

    const token = await postForm(meta.token_endpoint, {
      grant_type: 'authorization_code',
      code: params.get('code'),
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
      resource,
    });
    const claims = claimsOf(token.access_token);
    const grant = {
      origin,
      token: token.access_token,
      clientId: client.client_id,
      revocation: meta.revocation_endpoint,
      access: claims.rtc ?? 'approval-required',
      expiresAt: new Date(Date.now() + token.expires_in * 1000).toISOString(),
    };

    mkdirSync(dirname(GRANT), { recursive: true, mode: 0o700 });
    writeFileSync(GRANT, JSON.stringify(grant, null, 2), { mode: 0o600 });
    chmodSync(GRANT, 0o600);

    return grant;
  } finally {
    server.close();
  }
}

/**
 * Revokes the saved grant at T3 and deletes it. When T3 doesn't confirm, the token may still work,
 * so the file stays: it is what a second try needs.
 */
export async function signOut(path = GRANT) {
  if (!existsSync(path)) {
    return 'no t3d grant saved';
  }

  const grant = JSON.parse(readFileSync(path, 'utf8'));

  let problem = null;

  try {
    const response = await fetch(grant.revocation, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: grant.token, client_id: grant.clientId }),
    });

    problem = response.ok ? null : `HTTP ${response.status}`;
  } catch (e) {
    problem = e.cause?.code ?? e.message;
  }

  if (problem) {
    throw new Error(
      `T3 did not confirm the revoke (${problem}), so the token may still work. The grant is kept ` +
        `in ${path}: try again, or delete the file`
    );
  }

  rmSync(path);

  return 't3d grant revoked and deleted';
}
