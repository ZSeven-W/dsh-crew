// Per-user loopback bearer token shared between the in-host dsh-crew hub and
// the standalone MCP shim (`src/hub-client.mjs`).
//
// Since DSH 0.3, WebServer routes default to `auth: 'required'` and reject
// unauthenticated HTTP callers with 401 before the plugin handler runs. The
// browser / Desktop UI authenticates via DSH's own session credentials, while
// external MCP clients (Claude Code, Codex, AGY, Grok) run in separate
// processes without a browser cookie. Passing a dynamic `auth` rule on the
// MCP-facing hub routes lets DSH 0.3 admit requests bearing this 0600-protected
// local token while keeping every browser request on DSH's `required` policy
// and rejecting unauthenticated callers with 401.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const TOKEN_PATTERN = /^[a-f0-9]{64}$/i;

export function hubTokenPath(home = homedir()) {
  return join(home, '.config', 'dsh-crew', 'hub.token');
}

export function readHubToken(tokenPath = hubTokenPath()) {
  try {
    const raw = readFileSync(tokenPath, 'utf8').trim();
    return TOKEN_PATTERN.test(raw) ? raw.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function ensureHubToken(tokenPath = hubTokenPath()) {
  const existing = readHubToken(tokenPath);
  if (existing !== null) return existing;
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 });
  const fresh = randomBytes(32).toString('hex');
  try {
    writeFileSync(tokenPath, `${fresh}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { chmodSync(tokenPath, 0o600); } catch {}
    return fresh;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const raced = readHubToken(tokenPath);
      if (raced !== null) return raced;
      writeFileSync(tokenPath, `${fresh}\n`, { encoding: 'utf8', mode: 0o600 });
      try { chmodSync(tokenPath, 0o600); } catch {}
      return fresh;
    }
    throw err;
  }
}

export function extractBearerToken(headers) {
  if (!headers) return null;
  let raw;
  if (typeof headers.get === 'function') {
    raw = headers.get('authorization');
  } else {
    raw = headers.authorization ?? headers.Authorization;
  }
  if (Array.isArray(raw)) raw = raw[0];
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+([a-f0-9]{64})$/i.exec(raw.trim());
  return match ? match[1].toLowerCase() : null;
}

export function hasValidHubToken(headers, expectedToken) {
  if (typeof expectedToken !== 'string' || !TOKEN_PATTERN.test(expectedToken)) return false;
  const provided = extractBearerToken(headers);
  if (provided === null) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken.toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * DSH >= 0.3 WebAuthenticationRule for MCP-facing hub routes:
 * requests carrying the local 0600 hub bearer token bypass browser-cookie auth
 * (DSH still enforces Host/Origin/cross-site source checks), while everything
 * else stays on DSH's `required` authentication policy.
 */
export function createHubRouteAuth(getToken) {
  return (request) => (hasValidHubToken(request?.headers, getToken()) ? 'anonymous' : 'required');
}
