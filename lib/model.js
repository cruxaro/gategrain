const MINUTE = 60_000;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  windowMs: 5 * MINUTE,
  lagMs: MINUTE,
  graceMs: 10 * MINUTE,
  futureSkewMs: 5 * MINUTE,
  latePolicy: 'revise',
});

export class DomainError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function record(value, fields) {
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(value).length !== fields.length
    || fields.some((key) => !Object.hasOwn(value, key))) {
    throw new DomainError(`Expected fields ${fields.join(', ')}.`);
  }
}

function identifier(value, label) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new DomainError(`${label} must be 1–48 characters using ASCII letters, digits, dots, hyphens or underscores.`);
  }
  return value;
}

export function timestamp(value) {
  if (typeof value !== 'string' || !UTC.test(value) || value < '2000' || value >= '2100') {
    throw new DomainError('Use UTC timestamps such as 2026-06-20T20:01:00.000Z (years 2000–2099).');
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) {
    throw new DomainError('Invalid UTC calendar time.');
  }
  return time;
}

function reason(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 180 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new DomainError('Enter a reason of 1–180 characters on a single line.');
  }
  return value.trim();
}

export function validateScan(value) {
  record(value, ['id', 'gate', 'ticket', 'direction', 'eventAt']);
  if (value.direction !== 'entry' && value.direction !== 'exit') {
    throw new DomainError('Direction must be entry or exit.');
  }
  timestamp(value.eventAt);
  return {
    id: identifier(value.id, 'Scan ID'),
    gate: identifier(value.gate, 'Gate'),
    ticket: identifier(value.ticket, 'Ticket'),
    direction: value.direction,
    eventAt: value.eventAt,
  };
}

export function watermarkCommand(value) {
  record(value, ['at', 'reason']);
  timestamp(value.at);
  return {type: 'watermark', at: value.at, reason: reason(value.reason)};
}

export function correctionCommand(value) {
  record(value, ['gate', 'id', 'action', 'expectedReceipt', 'reason']);
  if (value.action !== 'count' && value.action !== 'void') {
    throw new DomainError('Correction action must be count or void.');
  }
  if (!Number.isSafeInteger(value.expectedReceipt) || value.expectedReceipt < 1) {
    throw new DomainError('Supply the receipt that last changed the scan state.');
  }
  return {
    type: 'correction',
    gate: identifier(value.gate, 'Gate'),
    id: identifier(value.id, 'Scan ID'),
    action: value.action,
    expectedReceipt: value.expectedReceipt,
    reason: reason(value.reason),
  };
}

export function configuration(policy) {
  if (policy !== 'hold' && policy !== 'revise') throw new DomainError('Late policy must be revise or hold.');
  return {...DEFAULT_CONFIG, latePolicy: policy};
}

export function newState(config) {
  return {config, seq: 0, watermark: null, maximum: null, scans: new Map(), windows: new Map(), unsettled: new Map(), audit: []};
}

const key = (gate, id) => `${gate}/${id}`;
export const iso = (time) => time === null ? null : new Date(time).toISOString();

function phase(watermark, end, grace) {
  if (watermark === null || watermark < end) return 'open';
  return watermark < end + grace ? 'closed' : 'sealed';
}

function revision(window, row, change, reasonText) {
  window.revisions.push({
    version: window.revisions.length + 1, seq: row.seq, processingAt: row.processingAt,
    change, reason: reasonText, phase: window.phase,
    entries: window.entries, exits: window.exits, net: window.entries - window.exits,
  });
}

function moveWatermark(state, next, row, source) {
  if (state.watermark !== null && next <= state.watermark) return;
  state.watermark = next;
  for (const [start, window] of state.unsettled) {
    const nextPhase = phase(next, window.end, state.config.graceMs);
    if (nextPhase === window.phase) continue;
    window.phase = nextPhase;
    if (nextPhase === 'sealed') state.unsettled.delete(start);
    revision(window, row, nextPhase === 'closed' ? 'window closed' : 'window sealed', source);
  }
}

function ensureWindow(state, start) {
  const end = start + state.config.windowMs;
  if (!state.windows.has(start)) {
    const window = {
      start, end, phase: phase(state.watermark, end, state.config.graceMs),
      entries: 0, exits: 0, revisions: [],
    };
    state.windows.set(start, window);
    if (window.phase !== 'sealed') state.unsettled.set(start, window);
  }
  return state.windows.get(start);
}

function tally(window, scan, amount) {
  if (scan.direction === 'entry') window.entries += amount;
  else window.exits += amount;
}

function acceptScan(state, scan, row) {
  const eventTime = timestamp(scan.eventAt);
  const receivedTime = timestamp(row.processingAt);
  const start = Math.floor(eventTime / state.config.windowMs) * state.config.windowMs;
  const identity = key(scan.gate, scan.id);
  const prior = state.scans.get(identity);
  const observed = {gate: scan.gate, id: scan.id, ticket: scan.ticket, direction: scan.direction, eventAt: scan.eventAt, windowStart: start};
  if (prior) {
    const outcome = JSON.stringify(prior.scan) === JSON.stringify(scan) ? 'duplicate' : 'conflict';
    return {...observed, outcome, relatedSeq: prior.seq};
  }
  if (eventTime > receivedTime + state.config.futureSkewMs) {
    return {...observed, outcome: 'future'};
  }
  const phaseAtReceipt = phase(state.watermark, start + state.config.windowMs, state.config.graceMs);
  if (phaseAtReceipt === 'sealed' || (phaseAtReceipt === 'closed' && state.config.latePolicy === 'hold')) {
    state.scans.set(identity, {scan, state: 'held', start, seq: row.seq, changeSeq: row.seq});
    return {...observed, outcome: 'held', windowPhase: phaseAtReceipt};
  }
  const outcome = phaseAtReceipt === 'closed' ? 'late revision' : state.maximum !== null && eventTime < state.maximum ? 'out of order' : 'counted';
  state.scans.set(identity, {scan, state: 'counted', start, seq: row.seq, changeSeq: row.seq});
  const window = ensureWindow(state, start);
  tally(window, scan, 1);
  revision(window, row, outcome, `${scan.gate} / ${scan.id}`);
  state.maximum = state.maximum === null ? eventTime : Math.max(state.maximum, eventTime);
  const next = Math.min(state.maximum - state.config.lagMs, receivedTime);
  moveWatermark(state, next, row, `Automatic progress from maximum event ${iso(state.maximum)} and receipt clock.`);
  return {...observed, outcome, windowPhase: phaseAtReceipt};
}

function applyCorrection(state, command, row) {
  const entry = state.scans.get(key(command.gate, command.id));
  if (!entry) throw new DomainError('The scan is missing at the current ledger head.', 409);
  if (entry.changeSeq !== command.expectedReceipt) throw new DomainError('The scan changed after this review was opened. Reopen the latest receipt and try again.', 409);
  if (command.action === 'void' && entry.state !== 'counted') throw new DomainError('Only a counted scan can be voided.', 409);
  if (command.action === 'count' && entry.state === 'counted') throw new DomainError('This scan is already counted.', 409);
  const window = ensureWindow(state, entry.start);
  const before = entry.state;
  entry.state = command.action === 'void' ? 'voided' : 'counted';
  entry.changeSeq = row.seq;
  tally(window, entry.scan, command.action === 'void' ? -1 : 1);
  const outcome = command.action === 'void' ? 'voided' : before === 'held' ? 'held scan counted' : 'reinstated';
  revision(window, row, outcome, command.reason);
  return {
    outcome, gate: entry.scan.gate, id: entry.scan.id, ticket: entry.scan.ticket,
    direction: entry.scan.direction, eventAt: entry.scan.eventAt, reason: command.reason,
    relatedSeq: entry.seq, windowStart: entry.start, windowPhase: window.phase,
  };
}

export function apply(state, row) {
  const previous = state.watermark;
  const {command} = row;
  let result;
  if (command.type === 'scan') {
    result = acceptScan(state, command.scan, row);
  } else if (command.type === 'watermark') {
    const next = timestamp(command.at);
    if (next > timestamp(row.processingAt) || (previous !== null && next <= previous)) {
      throw new DomainError('A manual watermark must advance and be no later than the receipt time.', 409);
    }
    moveWatermark(state, next, row, command.reason);
    result = {outcome: 'watermark moved', reason: command.reason};
  } else if (command.type === 'correction') {
    result = applyCorrection(state, command, row);
  } else {
    throw new Error('Ledger contains an unsupported command.');
  }
  const item = {
    ...result, seq: row.seq, type: command.type, processingAt: row.processingAt,
    watermarkBefore: iso(previous), watermarkAfter: iso(state.watermark),
  };
  state.audit.push(item);
  state.seq = row.seq;
  return item;
}

export function present(state, {windowStart, auditBefore, focus, historyBefore} = {}) {
  const latest = [...state.windows.values()].sort((a, b) => b.start - a.start).filter((window) => windowStart === undefined || window.start < windowStart);
  const firstPage = latest.slice(0, 16);
  const fallback = firstPage.find((window) => window.phase === 'sealed') ?? firstPage.find((window) => window.phase === 'closed') ?? firstPage[0];
  const selected = state.windows.get(focus) ?? fallback;
  const revisions = selected?.revisions ?? [];
  const revisionEnd = historyBefore === undefined ? revisions.length : Math.min(historyBefore - 1, revisions.length);
  const history = revisions.slice(Math.max(0, revisionEnd - 40), revisionEnd).reverse();
  const auditEnd = auditBefore === undefined ? state.seq : Math.min(auditBefore - 1, state.seq);
  const audit = state.audit.slice(Math.max(0, auditEnd - 40), auditEnd).reverse().map((item) => {
    const entry = item.gate && state.scans.get(key(item.gate, item.id));
    return {...item, scanState: entry ? entry.state : undefined, scanChangeSeq: entry ? entry.changeSeq : undefined};
  });
  const summarize = ({start, end, phase: windowPhase, entries, exits, revisions: changes}) => ({
    start: iso(start), end: iso(end), phase: windowPhase,
    entries, exits, net: entries - exits, revision: changes.length,
  });
  return {
    config: state.config, seq: state.seq, watermark: iso(state.watermark), maximumEventTime: iso(state.maximum),
    processingAt: state.audit.at(-1)?.processingAt ?? null,
    windows: firstPage.map(summarize),
    olderWindows: latest.length > firstPage.length ? iso(firstPage.at(-1).start) : null,
    selected: selected ? {...summarize(selected), history, olderHistory: revisionEnd > history.length ? history.at(-1).version : null} : null,
    audit, olderAudit: auditEnd > audit.length ? audit.at(-1).seq : null,
  };
}
