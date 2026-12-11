const $ = (selector) => document.querySelector(selector);

function element(tag, text, className) {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}

const clock = (value) => value ? value.slice(11, 19) : '—';
const hhmm = (value) => value.slice(11, 16);
const day = (value) => value?.slice(0, 10) ?? '';
const interval = (item) => `${hhmm(item.start)}–${hhmm(item.end)}`;
const number = new Intl.NumberFormat('en-US');
const delta = (value) => value > 0 ? `+${number.format(value)}` : number.format(value);
const warned = new Set(['held', 'conflict', 'future', 'voided']);
const special = new Set(['late revision', 'reinstated', 'held scan counted', 'watermark moved']);
let through = null;
let options = {};
let data;
let serial = 0;
let inFlight = false;
let correction;

function announce(message, isError = false) {
  const notice = $('#notice');
  notice.hidden = !message;
  notice.classList.toggle('error', isError);
  notice.textContent = message ?? '';
}

async function request(url, payload) {
  const response = await fetch(url, payload === undefined ? undefined : {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Gategrain-Client': '1'},
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'The ledger request failed.');
  return result;
}

function changeView(update) {
  options = {...options, ...update};
  void refresh(true);
}

async function refresh(force = false) {
  if (!force && inFlight) return;
  const latest = ++serial;
  inFlight = true;
  const query = new URLSearchParams();
  if (through !== null) query.set('through', through);
  for (const [key, value] of Object.entries(options)) if (value !== null) query.set(key, value);
  try {
    if (!force && data) {
      const {head} = await request('/api/head');
      if (latest !== serial) return;
      if (head === data.head) {
        connected();
        return;
      }
    }
    const next = await request(`/api/view?${query}`);
    if (latest !== serial) return;
    connected();
    if (force || data?.head !== next.head) {
      data = next;
      render();
    }
  } catch (error) {
    if (latest !== serial) return;
    $('.connection').classList.add('offline');
    $('#connection').textContent = 'Disconnected';
    if (force) announce(error.message, true);
  } finally {
    if (latest === serial) inFlight = false;
  }
}

function connected() {
  $('.connection').classList.remove('offline');
  $('#connection').textContent = 'Local workspace';
}

function setPosition(position) {
  through = position;
  if (through !== null) {
    $('#open-import').disabled = true;
    $('#open-watermark').disabled = true;
    for (const button of $('#audit').querySelectorAll('button')) button.disabled = true;
  }
  options = {window: options.window ?? null};
  void refresh(true);
}

function pill(label, type = label) {
  return element('span', label, `pill ${warned.has(type) ? 'warning' : special.has(type) ? 'accent' : type === 'open' ? 'open' : ''}`);
}

function render() {
  $('#welcome').hidden = data.head !== 0 || data.config.latePolicy !== 'revise';
  $('#open-import').disabled = through !== null;
  $('#open-watermark').disabled = through !== null;
  $('#watermark-value').textContent = clock(data.watermark);
  $('#watermark-detail').textContent = data.maximumEventTime ? `Max counted event ${day(data.maximumEventTime)} · ${clock(data.maximumEventTime)}` : 'No counted event times';
  $('#watermark-value').title = data.watermark ?? '';
  $('#processing-value').textContent = clock(data.processingAt);
  $('#processing-detail').textContent = data.processingAt ? `${day(data.processingAt)} · Receipt #${data.seq}` : 'Waiting for a scan';
  $('#policy-value').textContent = data.config.latePolicy === 'revise' ? 'Revise closed windows' : 'Hold late scans';
  $('#policy-detail').textContent = data.config.latePolicy === 'revise' ? '10 min correction horizon' : 'Supervisor review after close';
  $('#replay-status').textContent = through === null ? `Live · ${data.head} receipts` : `Replay · ${data.seq} of ${data.head} receipts`;
  $('#replay-range').max = data.head;
  $('#replay-range').value = data.seq;
  $('#replay-range').setAttribute('aria-valuetext', `Receipt ${data.seq} of ${data.head}`);
  $('#replay-range').disabled = data.head === 0;
  $('#replay-max').textContent = data.head;
  $('#previous').disabled = data.seq === 0;
  $('#next').disabled = data.seq >= data.head;
  $('#live').disabled = through === null;
  $('#export').href = `/api/export?through=${data.seq}`;
  $('#head-hash').textContent = `Receipt ${data.seq} · SHA-256 ${data.hash.slice(0, 12)}`;
  $('#head-hash').title = data.hash;
  renderWindows();
  renderHistory();
  renderAudit();
}

function renderWindows() {
  const list = $('#windows');
  list.replaceChildren();
  if (!data.windows.length) list.append(element('p', 'Counted scans will appear in their event-time window.', 'empty'));
  for (const item of data.windows) {
    const selected = item.start === data.selected?.start;
    const card = element('button', undefined, 'window');
    card.type = 'button';
    card.setAttribute('aria-pressed', selected);
    card.setAttribute('aria-label', `${day(item.start)} ${interval(item)}, revised ${item.revision} times, ${item.phase}, net ${item.net}`);
    const title = element('span', undefined, 'window-title');
    title.append(element('strong', interval(item)), pill(item.phase));
    const counts = element('span', undefined, 'window-counts');
    counts.append(element('strong', delta(item.net)), element('span', `${item.entries} in · ${item.exits} out`));
    card.append(title, counts, element('span', `${day(item.start)} · r${item.revision}`, 'window-date'));
    card.addEventListener('click', () => changeView({window: item.start, historyBefore: null}));
    list.append(card);
  }
  $('#older-windows').hidden = !data.olderWindows;
  $('#newest-windows').hidden = !options.windowBefore;
}

function renderHistory() {
  const section = $('#history');
  $('#history-phase').replaceChildren();
  section.replaceChildren();
  const item = data.selected;
  $('#history-description').textContent = item ? `${day(item.start)} · ${interval(item)} UTC` : 'Select a window to view its changes.';
  if (!item) {
    section.append(element('p', 'No window revisions at this position.', 'empty'));
  } else {
    $('#history-phase').append(pill(item.phase));
    const history = element('ol', undefined, 'timeline');
    history.setAttribute('aria-label', 'Window revisions newest first');
    for (const stage of item.history) {
      const line = element('li');
      const top = element('div', undefined, 'revision-top');
      top.append(element('span', `r${stage.version}`, 'revision-id'), element('strong', stage.change), element('span', delta(stage.net), 'revision-net'));
      const values = element('span', `${stage.entries} in · ${stage.exits} out · Receipt #${stage.seq}`, 'revision-values');
      line.append(top, values, element('p', stage.reason));
      history.append(line);
    }
    section.append(history);
  }
  $('#older-history').hidden = !item?.olderHistory;
  $('#newest-history').hidden = !options.historyBefore;
}

function timeCell(value) {
  const cell = element('td');
  cell.append(element('strong', clock(value), 'tabular'));
  if (value) {
    cell.title = value;
    cell.append(element('small', day(value)));
  }
  return cell;
}

function renderAudit() {
  const table = $('#audit');
  table.replaceChildren();
  if (!data.audit.length) {
    const row = element('tr');
    const cell = element('td', 'No receipts at this ledger position.', 'empty');
    cell.colSpan = 5;
    row.append(cell);
    table.append(row);
  }
  for (const item of data.audit) {
    const row = element('tr');
    const ref = element('td', `#${item.seq}`, 'receipt-id');
    if (item.relatedSeq) ref.append(element('small', `↳ #${item.relatedSeq}`));
    const target = element('td');
    target.append(element('strong', item.gate ? `${item.gate} / ${item.id}` : 'Operator watermark'));
    if (item.ticket) target.append(element('small', `${item.ticket} · ${item.direction}`));
    if (item.reason) target.append(element('small', item.reason, 'reason'));
    if (item.watermarkAfter !== item.watermarkBefore) {
      target.append(element('small', `Watermark → ${clock(item.watermarkAfter)}`, 'tabular'));
      target.title = `${item.watermarkBefore ?? 'Unset'} → ${item.watermarkAfter}`;
    }
    const outcome = element('td');
    outcome.append(pill(item.outcome));
    if (through === null && item.seq === item.scanChangeSeq) {
      const label = item.scanState === 'counted' ? 'Void' : item.scanState === 'held' ? 'Count' : 'Reinstate';
      const action = element('button', label, 'text-button');
      action.type = 'button';
      action.setAttribute('aria-label', `${label} scan ${item.gate} ${item.id}`);
      action.addEventListener('click', () => openCorrection(item, label));
      outcome.append(action);
    }
    row.append(ref, target, timeCell(item.eventAt), timeCell(item.processingAt), outcome);
    table.append(row);
  }
  $('#older-audit').hidden = !data.olderAudit;
  $('#newest-audit').hidden = !options.auditBefore;
}

function openDialog(id) {
  if (!data || through !== null) return;
  const dlg = $(id);
  dlg.querySelector('.form-error').textContent = '';
  dlg.showModal();
}

function openCorrection(item, label) {
  if (through !== null) return;
  correction = {gate: item.gate, id: item.id, action: label === 'Void' ? 'void' : 'count', expectedReceipt: item.seq};
  $('#correction-description').textContent = `${label} ${item.gate} / ${item.id} (${item.direction} at ${item.eventAt}). The original receipt and past totals remain in history.`;
  $('#correction-reason').value = '';
  $('#correction-submit').textContent = `${label} scan`;
  openDialog('#correction-dialog');
}

function submit(formId, route, payload, summary) {
  $(formId).addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!data || through !== null) return;
    const form = event.currentTarget;
    const button = form.querySelector('button[type="submit"]');
    const errorField = form.querySelector('.form-error');
    errorField.textContent = '';
    button.disabled = true;
    try {
      const result = await request(route, payload());
      form.closest('dialog').close();
      form.reset();
      announce(summary(result));
      if (through === null) {
        options.auditBefore = null;
        options.historyBefore = null;
      }
      await refresh(true);
    } catch (error) {
      errorField.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function scanPayload() {
  const value = $('#scan-json').value.trim();
  try {
    return value.startsWith('[') ? JSON.parse(value) : value.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  } catch {
    throw new Error('Check the scan payload for invalid JSON.');
  }
}

function batchSummary({receipts}) {
  const outcomes = new Map();
  for (const item of receipts) outcomes.set(item.outcome, (outcomes.get(item.outcome) ?? 0) + 1);
  return `Recorded ${receipts.length} ${receipts.length === 1 ? 'receipt' : 'receipts'}. ${[...outcomes].map(([label, count]) => `${count} ${label}`).join(' · ')}.`;
}

$('#open-import').addEventListener('click', () => openDialog('#import-dialog'));
$('#open-watermark').addEventListener('click', () => {
  $('#watermark-at').value = new Date().toISOString();
  openDialog('#watermark-dialog');
});
for (const button of document.querySelectorAll('[data-cancel]')) button.addEventListener('click', () => button.closest('dialog').close());
$('#scan-file').addEventListener('change', async (event) => {
  const file = event.currentTarget.files[0];
  if (!file) return;
  const error = $('#import-form .form-error');
  try {
    if (file.size > 128 * 1024) throw new Error('Choose a file smaller than 128 KiB.');
    $('#scan-json').value = await file.text();
    error.textContent = '';
  } catch (failure) {
    error.textContent = failure.message;
  }
});
submit('#import-form', '/api/ingest', scanPayload, batchSummary);
submit('#watermark-form', '/api/watermark', () => ({at: $('#watermark-at').value.trim(), reason: $('#watermark-reason').value}), () => 'Watermark advanced.');
submit('#correction-form', '/api/correction', () => ({...correction, reason: $('#correction-reason').value}), () => 'Correction recorded.');
$('#run-demo').addEventListener('click', async (event) => {
  if (through !== null || data?.head !== 0) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await request('/api/demo', null);
    announce('Practice receipts loaded. Replay through receipt #4 to see the first window before the east gate uploaded its scans.');
    setPosition(null);
  } catch (error) {
    announce(error.message, true);
  } finally {
    button.disabled = false;
  }
});
$('#previous').addEventListener('click', () => setPosition(data.seq - 1));
$('#next').addEventListener('click', () => setPosition(data.seq + 1));
$('#live').addEventListener('click', () => setPosition(null));
$('#replay-range').addEventListener('input', (event) => setPosition(Number(event.currentTarget.value)));
$('#newest-windows').addEventListener('click', () => changeView({windowBefore: null, window: null, historyBefore: null}));
$('#older-windows').addEventListener('click', () => changeView({windowBefore: data.olderWindows, window: null, historyBefore: null}));
$('#newest-history').addEventListener('click', () => changeView({historyBefore: null}));
$('#older-history').addEventListener('click', () => changeView({historyBefore: data.selected.olderHistory, window: data.selected.start}));
$('#newest-audit').addEventListener('click', () => changeView({auditBefore: null}));
$('#older-audit').addEventListener('click', () => changeView({auditBefore: data.olderAudit}));
void refresh(true);
setInterval(() => void refresh(), 2000);
