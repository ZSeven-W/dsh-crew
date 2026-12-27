import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createHubRouteAuth,
  ensureHubToken,
  extractBearerToken,
  hasValidHubToken,
  hubTokenPath,
  readHubToken,
} from '../src/hub-token.mjs';

test('ensureHubToken creates a persistent 0600 hex token and reuses it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-crew-token-'));
  try {
    const tokenFile = hubTokenPath(dir);
    assert.equal(readHubToken(tokenFile), null);
    const first = ensureHubToken(tokenFile);
    assert.match(first, /^[a-f0-9]{64}$/);
    assert.equal(readHubToken(tokenFile), first);
    assert.equal(ensureHubToken(tokenFile), first);
    if (process.platform !== 'win32') {
      assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createHubRouteAuth admits valid Bearer tokens as anonymous and keeps everything else required', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-crew-auth-'));
  try {
    const token = ensureHubToken(hubTokenPath(dir));
    const authRule = createHubRouteAuth(() => token);

    // Node plain headers object
    assert.equal(authRule({ headers: { authorization: `Bearer ${token}` } }), 'anonymous');
    assert.equal(authRule({ headers: { authorization: `bearer ${token.toUpperCase()}` } }), 'anonymous');

    // Fetch Headers object (DSH 0.3 WebAuthRequest supports both)
    assert.equal(authRule({ headers: new Headers({ Authorization: `Bearer ${token}` }) }), 'anonymous');

    // Missing, malformed, or wrong token stays on DSH's `required` browser auth policy
    assert.equal(authRule({ headers: {} }), 'required');
    assert.equal(authRule({ headers: { authorization: 'Bearer not-a-token' } }), 'required');
    assert.equal(authRule({ headers: { authorization: `Bearer ${'0'.repeat(64)}` } }), 'required');
    assert.equal(extractBearerToken({ authorization: `Basic ${token}` }), null);
    assert.equal(hasValidHubToken({ authorization: `Bearer ${token}` }, null), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
