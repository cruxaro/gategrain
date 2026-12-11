import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {apply, configuration, DomainError, newState, present, timestamp} from './model.js';

export const MAX_RECEIPTS = 10_000;
const ZERO = '0'.repeat(64);
const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export class Ledger {
  constructor(path, policy) {
    this.db = new DatabaseSync(path, {enableForeignKeyConstraints: true});
    try {
      this.db.exec(`
        PRAGMA busy_timeout=3000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA trusted_schema=OFF;
        CREATE TABLE IF NOT EXISTS configuration (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS receipts (
          seq INTEGER PRIMARY KEY,
          processingAt TEXT NOT NULL,
          command TEXT NOT NULL,
          prior TEXT NOT NULL,
          hash TEXT NOT NULL
        ) STRICT;
      `);
      const requested = configuration(policy ?? 'revise');
      this.db.prepare('INSERT OR IGNORE INTO configuration VALUES (1, ?)').run(JSON.stringify(requested));
      const stored = JSON.parse(this.db.prepare('SELECT data FROM configuration WHERE id=1').get().data);
      this.config = configuration(stored.latePolicy);
      if (JSON.stringify(stored) !== JSON.stringify(this.config)) throw new Error('Unsupported ledger configuration.');
      if (policy !== undefined && policy !== stored.latePolicy) throw new Error('This workspace already uses a different late policy.');
      this.anchor = digest('gategrain-ledger/1', this.config, ZERO);
      this.rows = this.db.prepare('SELECT * FROM receipts WHERE seq <= ? ORDER BY seq');
      this.head = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM receipts');
      this.insert = this.db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?)');
      this.rebuild(this.head.get().seq);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  rebuild(through) {
    let prior = this.anchor;
    const state = newState(this.config);
    const journal = this.rows.all(through).map((record) => {
      const {seq, processingAt, command, hash} = record;
      if (seq !== state.seq + 1 || record.prior !== prior || hash !== digest(seq, processingAt, command, prior)) {
        throw new Error(`Ledger integrity check failed at receipt ${seq}.`);
      }
      timestamp(processingAt);
      const row = {...record, command: JSON.parse(command)};
      apply(state, row);
      prior = hash;
      return row;
    });
    if (state.seq !== through) throw new Error('Ledger snapshot is incomplete.');
    return {state, journal, prior};
  }

  append(commands, {requireEmpty = false} = {}) {
    if (!commands.length) throw new DomainError('Provide at least one receipt.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const head = this.head.get().seq;
      if (requireEmpty && head !== 0) throw new DomainError('The exercise requires an empty workspace.', 409);
      if (head + commands.length > MAX_RECEIPTS) throw new DomainError('The workspace has reached 10,000 receipts. Export its journal and open a new workspace.', 409);
      const {state, prior} = this.rebuild(head);
      let hash = prior;
      const receipts = commands.map(({processingAt, command}, index) => {
        timestamp(processingAt);
        const seq = head + index + 1;
        const payload = JSON.stringify(command);
        const nextHash = digest(seq, processingAt, payload, hash);
        const result = apply(state, {seq, processingAt, command});
        this.insert.run(seq, processingAt, payload, hash, nextHash);
        hash = nextHash;
        return result;
      });
      this.db.exec('COMMIT');
      return {head: state.seq, hash, receipts};
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  view(through, options) {
    const head = this.headSequence();
    if (through !== undefined && through > head) throw new DomainError('Replay position is beyond the ledger head.', 404);
    const {state, prior} = this.rebuild(through ?? head);
    return {...present(state, options), head, hash: prior};
  }

  export(through) {
    const head = this.headSequence();
    if (through !== undefined && through > head) throw new DomainError('Replay position is beyond the ledger head.', 404);
    const {state, journal, prior} = this.rebuild(through ?? head);
    return {format: 'gategrain-ledger/1', config: this.config, through: state.seq, anchor: this.anchor, hash: prior, journal};
  }

  headSequence() {
    return this.head.get().seq;
  }

  close() {
    this.db.close();
  }
}
