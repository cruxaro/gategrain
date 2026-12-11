import {createServer} from 'node:http';
import {lstatSync, mkdirSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Ledger} from './lib/ledger.js';
import {correctionCommand, DomainError, timestamp, validateScan, watermarkCommand} from './lib/model.js';
import {DEMO} from './lib/demo.js';

const MAX_BODY_BYTES = 128 * 1024;
const MAX_BATCH = 200;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']],
]);

function integer(value, name, minimum) {
  if (!/^(0|[1-9]\d{0,8})$/.test(value) || Number(value) < minimum) {
    throw new DomainError(`${name} must be an integer of at least ${minimum}.`);
  }
  return Number(value);
}

function query(url) {
  const fields = {
    through: ['through', (value) => integer(value, 'Replay position', 0)],
    auditBefore: ['auditBefore', (value) => integer(value, 'Audit cursor', 1)],
    historyBefore: ['historyBefore', (value) => integer(value, 'Revision cursor', 1)],
    windowStart: ['windowBefore', timestamp],
    focus: ['window', timestamp],
  };
  return Object.fromEntries(Object.entries(fields).flatMap(([key, [name, parse]]) => (
    url.searchParams.has(name) ? [[key, parse(url.searchParams.get(name))]] : []
  )));
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new DomainError('Send application/json.', 415);
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    throw new DomainError('The request exceeds 128 KiB.', 413);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new DomainError('The request exceeds 128 KiB.', 413);
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks)));
  } catch {
    throw new DomainError('The request is not valid UTF-8 JSON.');
  }
}

function ingest(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_BATCH) {
    throw new DomainError('Send a JSON array of 1–200 scans.');
  }
  return value.map((scan) => ({type: 'scan', scan: validateScan(scan)}));
}

function reply(response, status, value, contentType = 'application/json; charset=utf-8', head = false) {
  response.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  response.end(head ? undefined : contentType.startsWith('application/json') ? JSON.stringify(value) : value);
}

function assertLocal(request, host) {
  if (request.headers.host !== host || (request.headers.origin && request.headers.origin !== `http://${host}`)
    || request.headers['sec-fetch-site'] === 'cross-site') {
    throw new DomainError('Open the console at its configured loopback address.', 403);
  }
}

function privateLedgerPath(workspace) {
  const directoryPath = resolve(workspace);
  mkdirSync(directoryPath, {recursive: true, mode: 0o700});
  const uid = process.getuid();
  const directory = lstatSync(directoryPath);
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error('Use a real workspace directory you own with private permissions (mode 0700).');
  }
  const path = resolve(directoryPath, 'ledger.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = lstatSync(path + suffix, {throwIfNoEntry: false});
    if (file && (!file.isFile() || file.uid !== uid || file.nlink !== 1)) {
      throw new Error('The workspace ledger and SQLite sidecars must be ordinary, unlinked files owned by this user.');
    }
  }
  return path;
}

export function startServer({workspace, port = 8084, policy, clock = () => new Date().toISOString()} = {}) {
  const ledger = new Ledger(privateLedgerPath(workspace), policy);
  let server;
  try {
    server = createServer({requestTimeout: 15_000, headersTimeout: 8_000}, async (request, response) => {
      try {
        const host = `127.0.0.1:${server.address().port}`;
        assertLocal(request, host);
        const url = new URL(request.url, `http://${host}`);
        if (url.host !== host) throw new DomainError('Invalid request target.', 403);
        const route = url.pathname;
        if (request.method === 'GET' && route === '/api/head') {
          return reply(response, 200, {head: ledger.headSequence()});
        }
        if (request.method === 'GET' && route === '/api/view') {
          const options = query(url);
          return reply(response, 200, ledger.view(options.through, options));
        }
        if (request.method === 'GET' && route === '/api/export') {
          response.setHeader('Content-Disposition', 'attachment; filename="gategrain-ledger.json"');
          return reply(response, 200, ledger.export(query(url).through));
        }
        if (request.method === 'POST' && ['/api/ingest', '/api/watermark', '/api/correction', '/api/demo'].includes(route)) {
          if (request.headers['x-gategrain-client'] !== '1') {
            throw new DomainError('Send X-Gategrain-Client: 1 for write requests.', 403);
          }
          const body = await readJson(request);
          if (route === '/api/demo') {
            if (body !== null) throw new DomainError('Send null to run the exercise.');
            if (ledger.config.latePolicy !== 'revise') throw new DomainError('The exercise uses the revise policy. Open an empty revise workspace to run it.', 409);
            return reply(response, 201, ledger.append(DEMO, {requireEmpty: true}));
          }
          const processingAt = clock();
          const commands = route === '/api/ingest' ? ingest(body) :
            [route === '/api/watermark' ? watermarkCommand(body) : correctionCommand(body)];
          return reply(response, 201, ledger.append(commands.map((command) => ({processingAt, command}))));
        }
        if ((request.method === 'GET' || request.method === 'HEAD') && assets.has(route)) {
          const [file, contentType] = assets.get(route);
          return reply(response, 200, readFileSync(new URL(`./public/${file}`, import.meta.url)), contentType, request.method === 'HEAD');
        }
        throw new DomainError('Route not found.', 404);
      } catch (error) {
        if (error instanceof DomainError) return reply(response, error.status, {error: error.message});
        if (error.code === 'ERR_SQLITE_ERROR' && error.errcode === 5) {
          return reply(response, 503, {error: 'The workspace is busy. Retry the scan batch with the same IDs.'});
        }
        console.error('Gategrain could not complete a request:', error.message);
        return reply(response, 500, {error: 'The workspace could not complete the request. Check the server log.'});
      }
    });
    server.keepAliveTimeout = 3000;
    server.on('close', () => ledger.close());
    server.listen(port, '127.0.0.1');
  } catch (error) {
    ledger.close();
    throw error;
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = integer(process.env.GATEGRAIN_PORT ?? '8084', 'GATEGRAIN_PORT', 1);
  if (port > 65535) throw new Error('GATEGRAIN_PORT must be between 1 and 65535.');
  const workspace = resolve(process.env.GATEGRAIN_WORKSPACE ?? 'var');
  const server = startServer({workspace, port, policy: process.env.GATEGRAIN_LATE_POLICY});
  server.once('listening', () => console.log(`Gategrain listening at http://127.0.0.1:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}
