import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { signOut } from '../src/t3auth.mjs';

/** A saved grant whose revocation endpoint answers with `status`. */
async function savedGrant(t, status) {
  const dir = mkdtempSync(join(tmpdir(), 'herd-grant-'));
  const server = createServer((_request, response) => response.writeHead(status).end());

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const path = join(dir, 'grant.json');
  const revocation = `http://127.0.0.1:${server.address().port}/revoke`;

  writeFileSync(path, JSON.stringify({ revocation, token: 'fake', clientId: 'test' }));

  return { path, server };
}

test('a confirmed revoke deletes the grant', async (t) => {
  const { path } = await savedGrant(t, 200);

  assert.equal(await signOut(path), 't3d grant revoked and deleted');
  assert.equal(existsSync(path), false);
});

test('a revoke T3 does not confirm is an error, and the grant is kept for another try', async (t) => {
  const failing = await savedGrant(t, 500);

  await assert.rejects(signOut(failing.path), /did not confirm the revoke \(HTTP 500\).*may still/);
  assert.equal(existsSync(failing.path), true);

  const down = await savedGrant(t, 200);

  await new Promise((resolve) => down.server.close(resolve));
  await assert.rejects(signOut(down.path), /did not confirm the revoke \(ECONNREFUSED\)/);
  assert.equal(existsSync(down.path), true);
});
