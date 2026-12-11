import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Ledger, MAX_RECEIPTS} from '../lib/ledger.js';
import {DEMO} from '../lib/demo.js';
import {reference} from './reference.js';

const at = (time) => `2026-06-20T${time}:00.000Z`;
function scan(id, event, processing, {gate = 'north', direction = 'entry', ticket = id} = {}) {
  return {processingAt: at(processing), command: {type: 'scan', scan: {id, gate, direction, eventAt: at(event), ticket}}};
}
function watermark(time) {
  return {processingAt: at(time), command: {type: 'watermark', at: at(time), reason: 'Gate signoff'}};
}
function correction(id, action, expectedReceipt, {gate = 'north'} = {}) {
  return {processingAt: at('20:30'), command: {type: 'correction', gate, id, action, expectedReceipt, reason: 'Matched to gate records'}};
}

function compareEveryPrefix(ledger) {
  const exported = ledger.export();
  const {config, journal} = exported;
  for (let through = 0; through <= journal.length; through++) {
    const expected = reference({config, journal: journal.slice(0, through)});
    const actual = ledger.view(through);
    assert.deepEqual(actual.windows.map(({start, entries, exits, net, phase}) => ({start, entries, exits, net, phase})), expected.windows, `windows at receipt ${through}`);
    assert.deepEqual(actual.audit.map((receipt) => receipt.outcome).reverse(), expected.statuses.slice(-40), `decisions at receipt ${through}`);
    assert.equal(actual.watermark, expected.watermark, `watermark at receipt ${through}`);
  }
}

test('the outage journal reproduces every audited prefix and independently calculated total', () => {
  const ledger = new Ledger(':memory:');
  ledger.append(DEMO);
  compareEveryPrefix(ledger);
  const focus = Date.parse(at('20:00'));
  const initial = ledger.view(4, {focus}).selected;
  const automatic = ledger.view(6, {focus}).selected;
  const reviewed = ledger.view(14, {focus}).selected;
  assert.deepEqual([initial.entries, initial.exits, initial.net], [3, 0, 3]);
  assert.deepEqual([automatic.entries, automatic.exits, automatic.net], [4, 1, 3]);
  assert.deepEqual([reviewed.entries, reviewed.exits, reviewed.net], [4, 1, 3]);
  assert.deepEqual(reviewed.history.map(({change, entries, exits}) => [change, entries, exits]), [
    ['voided', 4, 1], ['held scan counted', 5, 1], ['window sealed', 4, 1],
    ['late revision', 4, 1], ['late revision', 4, 0], ['window closed', 3, 0],
    ['out of order', 3, 0], ['counted', 2, 0], ['counted', 1, 0],
  ]);
  assert.throws(() => ledger.append(DEMO, {requireEmpty: true}), /empty workspace/);
  ledger.close();
});

test('half-open windows, exact closure and seal boundaries, and held retries', () => {
  const ledger = new Ledger(':memory:');
  const receipts = ledger.append([
    scan('start', '20:00', '20:02'), watermark('20:05'),
    scan('late', '20:04', '20:06'), scan('next', '20:05', '20:06'),
    watermark('20:15'), scan('held', '20:03', '20:16'), scan('held', '20:03', '20:17'),
    correction('held', 'count', 6), correction('held', 'void', 8), correction('held', 'count', 9),
  ]).receipts;
  assert.deepEqual(receipts.map((item) => item.outcome), [
    'counted', 'watermark moved', 'late revision', 'counted', 'watermark moved',
    'held', 'duplicate', 'held scan counted', 'voided', 'reinstated',
  ]);
  assert.equal(ledger.view(10, {focus: Date.parse(at('20:00'))}).selected.entries, 3);
  assert.equal(ledger.view(2).selected.phase, 'closed');
  assert.equal(ledger.view(5, {focus: Date.parse(at('20:00'))}).selected.phase, 'sealed');
  compareEveryPrefix(ledger);
  ledger.close();
});

test('hold policy audits an offline gate, isolates scanner IDs and ignores future clock spikes', () => {
  const ledger = new Ledger(':memory:', 'hold');
  const receipts = ledger.append([
    scan('same', '20:04', '20:04'),
    scan('future', '20:12', '20:06'),
    scan('same', '20:04', '20:06', {gate: 'east'}),
    scan('edge', '20:11', '20:06'),
    scan('held', '20:04', '20:07', {gate: 'east'}),
    scan('future', '20:12', '20:07'),
    correction('held', 'count', 5, {gate: 'east'}),
  ]).receipts;
  assert.deepEqual(receipts.map((item) => item.outcome), ['counted', 'future', 'counted', 'counted', 'held', 'counted', 'held scan counted']);
  assert.equal(receipts[1].watermarkBefore, receipts[1].watermarkAfter);
  compareEveryPrefix(ledger);
  ledger.close();
});

test('accepted clock skew cannot close a window ahead of receipt time', () => {
  const ledger = new Ledger(':memory:', 'hold');
  const receipts = ledger.append([
    scan('early', '20:01', '20:01'),
    scan('fast-clock', '20:08', '20:03'),
    scan('open-window', '20:04', '20:04'),
    scan('fast-clock', '20:08', '20:05'),
    scan('closes-window', '20:04', '20:05'),
    scan('clock-regression', '20:05', '20:04'),
    scan('later-count', '20:06', '20:07'),
  ]).receipts;
  assert.deepEqual(receipts.map(({outcome}) => outcome), ['counted', 'counted', 'out of order', 'duplicate', 'out of order', 'out of order', 'out of order']);
  assert.deepEqual(receipts.map(({watermarkAfter}) => watermarkAfter), [
    at('20:00'), at('20:03'), at('20:04'), at('20:04'), at('20:05'), at('20:05'), at('20:07'),
  ]);
  assert.equal(ledger.view(4, {focus: Date.parse(at('20:00'))}).selected.phase, 'open');
  assert.equal(ledger.view(5, {focus: Date.parse(at('20:00'))}).selected.phase, 'closed');
  compareEveryPrefix(ledger);
  ledger.close();
});

test('independent reference checks shuffled reconnect receipts under both policies', () => {
  const base = Date.parse(at('20:00'));
  const utc = (minutes) => new Date(base + minutes * 60_000).toISOString();
  for (const policy of ['hold', 'revise']) {
    const ledger = new Ledger(':memory:', policy);
    const commands = Array.from({length: 78}, (_, index) => ({
      processingAt: utc(index / 4 + 2),
      command: {
        type: 'scan',
        scan: {
          id: `scan-${index % 59}`,
          gate: index % 3 === 0 ? 'east' : 'north', ticket: `T-${index % 59}`,
          eventAt: utc(((index * 13) % 61) / 4), direction: index % 4 === 0 ? 'exit' : 'entry',
        },
      },
    }));
    ledger.append(commands);
    compareEveryPrefix(ledger);
    assert.ok(ledger.view().olderAudit);
    ledger.close();
  }
});

test('a failed multi-receipt transaction leaves no partial write and a lost acknowledgement can be retried', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'gategrain-ledger-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const path = join(directory, 'ledger.sqlite');
  let ledger = new Ledger(path);
  assert.throws(() => ledger.append([scan('initial', '20:01', '20:01'), correction('missing', 'void', 1)]), /missing/);
  assert.equal(ledger.view().seq, 0);
  ledger.append([scan('initial', '20:01', '20:01')]);
  const first = ledger.view();
  ledger.close();

  ledger = new Ledger(path);
  assert.deepEqual(ledger.view(), first);
  assert.equal(ledger.append([scan('initial', '20:01', '20:03')]).receipts[0].outcome, 'duplicate');
  assert.equal(ledger.view().selected.entries, 1);
  ledger.append([correction('initial', 'void', 1), correction('initial', 'count', 3)]);
  assert.throws(() => ledger.append([correction('initial', 'void', 1)]), /changed after/);
  assert.equal(ledger.view().head, 4);
  assert.equal(ledger.view().selected.entries, 1);
  ledger.close();
  assert.throws(() => new Ledger(path, 'hold'), /different late policy/);

  const raw = new DatabaseSync(path);
  raw.prepare('UPDATE receipts SET processingAt = ? WHERE seq = 2').run(at('20:04'));
  raw.close();
  assert.throws(() => new Ledger(path), /integrity check failed at receipt 2/);
});

test('window and revision pagination preserves the requested replay prefix', () => {
  const ledger = new Ledger(':memory:');
  const start = Date.parse(at('20:00'));
  const commandAt = (index, within = 0) => {
    const time = new Date(start + (index * 5 + within) * 60_000).toISOString();
    return {processingAt: time, command: {type: 'scan', scan: {id: `s-${index}-${within}`, gate: 'east', direction: 'entry', eventAt: time, ticket: 'test'}}};
  };
  const commands = Array.from({length: 50}, (_, index) => commandAt(0, index / 50));
  ledger.append([...commands, ...Array.from({length: 21}, (_, index) => commandAt(index + 1))]);
  const recent = ledger.view();
  const earlier = ledger.view(undefined, {windowStart: Date.parse(recent.olderWindows), focus: start});
  assert.equal(recent.windows.length, 16);
  assert.equal(earlier.windows.length, 6);
  assert.ok(earlier.selected.olderHistory);
  const back = ledger.view(55, {focus: start, historyBefore: earlier.selected.olderHistory});
  assert.ok(back.selected.history.every((item) => item.seq <= 55));
  assert.deepEqual(recent.audit.map(({seq}) => seq), Array.from({length: 40}, (_, index) => 71 - index));
  assert.equal(ledger.view(undefined, {auditBefore: recent.olderAudit}).audit[0].seq, 31);
  ledger.close();
});

test('the receipt cap holds for duplicate retries and preserves the preceding hash', () => {
  const ledger = new Ledger(':memory:');
  const event = scan('repeated', '20:01', '20:02');
  const {hash} = ledger.append(Array(MAX_RECEIPTS - 1).fill(event));
  assert.throws(() => ledger.append([event, event]), /reached 10,000 receipts/);
  assert.equal(ledger.view().hash, hash);
  assert.equal(ledger.append([event]).head, MAX_RECEIPTS);
  assert.throws(() => ledger.append([event]), /reached 10,000 receipts/);
  assert.equal(ledger.view().selected.entries, 1);
  ledger.close();
});
