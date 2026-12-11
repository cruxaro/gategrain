import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chmodSync, existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {startServer} from '../server.js';

function submit(base, path, payload, headers = {}) {
  return fetch(base + path, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-gategrain-client': '1', ...headers},
    body: JSON.stringify(payload),
  });
}

test('loopback API ingests scanner batches atomically and binds JSON exports to the replay receipt', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'gategrain-http-'));
  const clock = () => '2026-06-20T20:09:00.000Z';
  const servers = [startServer({workspace, port: 0, clock}), startServer({workspace, port: 0, clock})];
  t.after(async () => {
    await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
    rmSync(workspace, {recursive: true, force: true});
  });
  await Promise.all(servers.map((server) => once(server, 'listening')));
  const [base, peer] = servers.map((server) => `http://127.0.0.1:${server.address().port}`);
  const scan = {id: '1', gate: 'north', ticket: 't-01', direction: 'entry', eventAt: '2026-06-20T20:00:00.000Z'};
  assert.equal((await fetch(base)).status, 200);
  assert.equal((await submit(base, '/api/ingest', [scan], {origin: 'https://other.example'})).status, 403);
  assert.equal((await submit(base, '/api/ingest', [scan], {'x-gategrain-client': ''})).status, 403);
  assert.equal((await submit(base, '/api/ingest', [scan, {...scan, eventAt: '2026-02-30T20:00:00.000Z'}])).status, 400);
  assert.equal((await submit(base, '/api/ingest', ['x'.repeat(132_000)])).status, 413);
  assert.equal((await fetch(base + '/api/view').then((response) => response.json())).head, 0);

  const confirmations = await Promise.all([submit(base, '/api/ingest', [scan]), submit(peer, '/api/ingest', [scan])]);
  assert.deepEqual(confirmations.map((response) => response.status), [201, 201]);
  const returned = await Promise.all(confirmations.map((response) => response.json()));
  assert.deepEqual(returned.map((result) => result.receipts[0].outcome).sort(), ['counted', 'duplicate']);
  assert.ok(returned.every((result) => result.receipts[0].processingAt === clock()));
  assert.equal((await submit(base, '/api/demo', null)).status, 409);
  assert.equal((await submit(base, '/api/watermark', {at: '2026-06-20T20:10:00.000Z', reason: 'Ahead of clock'})).status, 409);
  assert.equal((await submit(base, '/api/correction', {gate: 'north', id: '1', action: 'void', expectedReceipt: 1, reason: 'Test ping'})).status, 201);
  const historical = await fetch(peer + '/api/view?through=2').then((response) => response.json());
  const exported = await fetch(base + '/api/export?through=2');
  const journal = await exported.json();
  assert.match(exported.headers.get('content-disposition'), /attachment/);
  assert.equal(historical.head, 3);
  assert.deepEqual(await fetch(base + '/api/head').then((response) => response.json()), {head: 3});
  assert.equal(historical.selected.net, 1);
  assert.equal(historical.hash, journal.hash);
  assert.equal(journal.through, 2);
  assert.equal(journal.journal.length, 2);
  assert.equal((await fetch(base + '/api/view?through=4')).status, 404);
});

test('startup refuses public workspace permissions and linked ledger files without modifying them', (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'gategrain-permissions-'));
  t.after(() => rmSync(workspace, {recursive: true, force: true}));
  const database = join(workspace, 'ledger.sqlite');
  chmodSync(workspace, 0o755);
  assert.throws(() => startServer({workspace, port: 0}), /private permissions/);
  assert.equal(lstatSync(workspace).mode & 0o777, 0o755);
  assert.equal(existsSync(database), false);
  chmodSync(workspace, 0o700);
  symlinkSync(join(workspace, 'absent-target'), database);
  assert.throws(() => startServer({workspace, port: 0}), /ordinary, unlinked files/);
  assert.equal(lstatSync(database).isSymbolicLink(), true);
  assert.equal(existsSync(join(workspace, 'absent-target')), false);
});
