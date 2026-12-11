# Operations and journal format

## Scanner ingest

Use a stable scan ID per gate. Keep the same gate, ID, direction, ticket and event timestamp when retrying after an interrupted connection. Use pseudonymous ticket IDs without names or payment data. The example event time is historical and can be replaced with the time of a live scan.

```sh
curl --fail-with-body http://127.0.0.1:8084/api/ingest \
  --header 'Content-Type: application/json' \
  --header 'X-Gategrain-Client: 1' \
  --data '[
    {
      "id": "E-410",
      "gate": "east",
      "ticket": "T-501",
      "direction": "entry",
      "eventAt": "2026-06-20T20:05:30.000Z"
    }
  ]'
```

Send one to 200 objects in a JSON array. The body limit is 128 KiB. Identifiers accept 1–48 ASCII letters, digits, dots, hyphens or underscores and start with a letter or digit. Timestamps use canonical UTC with three fractional digits and years 2000–2099. Direction is `entry` or `exit`.

The API responds with HTTP 201 after a durable commit, with `head`, `hash` and the individual `receipts`. Read each receipt outcome. Outcome values include `counted`, `out of order`, `late revision`, `held`, `duplicate`, `conflict` and `future`. Validation errors reject the whole batch without adding a receipt.

## Operator API

Browser controls call these write endpoints using the same JSON and application headers shown above.

- `POST /api/watermark` takes `{"at":"2026-06-20T20:17:00.000Z","reason":"All scheduled gate uploads accounted for."}`. The timestamp must advance and be at or before processing time.
- `POST /api/correction` takes `{"gate":"east","id":"E-410","action":"count","expectedReceipt":12,"reason":"Confirmed in signed shift report."}`. Actions are `count` or `void`. Use the scan's `scanChangeSeq` from the current view as `expectedReceipt` to avoid applying changes to stale state.
- `POST /api/demo` takes JSON `null` and loads synthetic timestamps and receipts into an empty revise workspace.

`GET /api/head` returns the latest sequence for polling. `GET /api/view` reconstructs state at the head. Add `?through=12` for the exact ledger prefix. The returned view contains both the replay position (`seq`) and live `head`. Window and history paging use `windowBefore` (UTC start time), `window` (focused window’s UTC start time), `historyBefore` (revision number), and `auditBefore` (receipt sequence). Pass the previous response’s cursor verbatim. Exports at `GET /api/export?through=12` include the full prefix, including receipts outside the view’s current page.

## Delivery and recovery

Gategrain runs as a local operator workspace. Scanner software is responsible for queued delivery, retrying, and preserving IDs across restarts. This package does not run remote gate agents. If a client loses an acknowledgement, it can retry an identical batch. Accepted identities influence the automatically calculated totals once. Each delivery attempt that reaches the journal consumes a receipt, including retries and conflicts. ID reuse with a different payload needs operator investigation. A future scan remains eligible for registration on retry when its timestamp falls within the clock allowance.

SQLite serializes writes. Each validated batch commits in one write transaction using WAL and FULL synchronous mode. If the application exits before commit, the batch does not become part of the ledger. A commit can succeed before its response reaches the client, which is why retries use stable IDs. Durability depends on the local disk and filesystem honoring sync requests. The service provides no replication, remote queue, or universal exactly-once delivery guarantee. There is no source completeness claim. The global watermark is an event-time heuristic, and venues should reconcile against physical gate reports when completeness matters.

Automatic progress uses the persisted receipt clock. For every automatically counted scan, the ledger takes the lower of that processing time and the largest counted event time less one minute, then advances if that value exceeds the current watermark. Clock regression cannot move it backward. Duplicate attempts, conflicts, future or held scans, and corrections leave automatic progress unchanged. With no eligible scan, use a reasoned manual advance to close the tail.

During replay, Gategrain derives scan identities, outcomes, watermark and window revisions from the persisted configuration and receipt order. Each receipt includes normalized original input, processing time, previous hash, and its own hash. The exported anchor is the SHA-256 of the UTF-8 encoding of `JSON.stringify(["gategrain-ledger/1", config, "000…"])` where the final string contains 64 zeroes. Each receipt hash is computed in the same way over `[seq, processingAt, JSON.stringify(command), prior]`. Keys in the exported configuration and normalized command use their recorded order. The chain can detect inconsistent rows and divergent copies when compared with a saved head hash. An actor who can rewrite the entire local database can also rewrite the chain.

One workspace supports at most 10,000 receipts. Export the journal and start a new workspace as the cap approaches. Keep the old SQLite database when preserving replay ability. Stop writers before copying the workspace and copy the directory as a unit, including any SQLite WAL files present. The JSON export is evidence for separate processing. The application reopens the SQLite workspace for continued use.

Serve this application only on its configured loopback address, without port forwarding or a public proxy. Loopback host and same-origin checks prevent ordinary web pages from submitting writes, but other local processes can access the service. The HTTP server has no user accounts or operator authentication. Treat the workspace and any journal exports as local audit data.

## References

- [Apache Beam programming guide on watermarks and late data](https://beam.apache.org/documentation/programming-guide/#watermarks-and-late-data)
- [Apache Flink concepts for event time and processing time](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/)
- [Node.js 24 SQLite API](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)
- [SQLite WAL behavior](https://www.sqlite.org/wal.html)
- [SQLite synchronous modes](https://www.sqlite.org/pragma.html#pragma_synchronous)
