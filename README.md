# Gategrain

Gategrain audits ticket scans arriving at a venue from scanners that may go offline. The browser console shows each scan’s event time, the service’s receipt time, its effect on the watermark, and the resulting window revision. Reviewers can inspect earlier totals, count a held scan, void a mistaken scan, or export the journal at a specific receipt.

![Desktop console showing event-time windows, a revision timeline, and the receipt log](docs/desktop-audit.png)

[View the narrow layout](docs/narrow-audit.png).

## Run locally

Requires Node.js 24 or newer on macOS or Linux. The app uses Node’s built-in SQLite and has no runtime packages to install.

Sign in to GitHub CLI with an account that has access to the private repository.

```sh
gh repo clone cruxaro/gategrain
cd gategrain
npm start
```

Open [127.0.0.1:8084](http://127.0.0.1:8084). The server listens only on that loopback address. Use `GATEGRAIN_WORKSPACE=/path/to/workspace` to choose a different data directory, or `GATEGRAIN_PORT=8085` to change the port. The default workspace is `var` inside the current directory. A new workspace uses the `revise` policy. Set `GATEGRAIN_LATE_POLICY=hold` before creating a workspace to send every closed-window scan to review. The stored policy remains fixed for that workspace.

An existing workspace must be a real directory owned by the account running Gategrain with private permissions such as mode `0700`. Gategrain applies those permissions when it creates a workspace.

The source distribution can also be packed with `npm pack`, extracted, and run with `node package/server.js`.

## Try a gate outage

1. In an empty revise workspace, select **Load practice receipts**. The synthetic June 20 replay includes an out-of-order scan, an offline East gate upload, a duplicate, an identity conflict, and two manual corrections.
2. Return to receipt **#4** using **Ledger position**. The 20:00–20:05 UTC window closed with 3 entries and 0 exits. By receipt **#6**, the East gate upload revised it to 4 entries and 1 exit.
3. Follow live and inspect **Window revisions**. A supervisor counted a held scan at #13, then voided a training scan at #14. The final window has 4 entries and 1 exit. Each revision shows what changed, the resulting counts, and the receipt that caused it.
4. Choose **Export JSON** to save the exact journal prefix shown on screen. In **Ingest scans**, paste a JSON array, paste one JSON scan per line, or open a JSON/NDJSON file. The live ledger assigns the receipt time.

## Timing and revisions

- Scans contain scanner-assigned event time. The service records processing time when it accepts each batch for processing, then assigns a monotonically increasing receipt sequence in the database. The sequence determines replay order, even if clocks repeat or regress.
- Five-minute UTC windows include their start and exclude their end. Entries and exits count scan records. Net equals entries minus exits and can be negative.
- After each automatically counted scan, the watermark can move toward the highest counted event time less one minute, capped at that scan’s processing time. A later counted receipt can move a clock-capped watermark even when its event time is older. The watermark never regresses. An operator can also advance it with an audited reason. Scan outcomes use the watermark before that receipt. A window closes when the watermark reaches its end. A watermark may advance while a gate remains offline.
- With `revise`, closed windows accept late scans until the watermark reaches ten minutes after their end. The `hold` policy holds all closed-window arrivals. Sealed windows hold late scans for either policy. An explicit correction can revise a sealed window.
- The first registered payload for a gate and scanner scan ID establishes identity. Resending the same payload records a duplicate receipt without changing totals. A conflicting payload records its own outcome and leaves the first scan in place. Scans more than five minutes ahead of processing time are recorded as future, with retry permitted.
- Corrections carry a reason and the receipt that last changed the scan’s status. If that status has changed since the reviewer opened the form, the API returns a conflict. Reviewers can count held records, void counted records, and reinstate voided records. Windows with only held scans appear once a reviewer counts one.

See the [HTTP API, journal format, and delivery guarantees](docs/operations.md).

## Verification

Run `npm test` for domain and HTTP tests. An independent calculation reads exported journal commands and recomputes window membership, then compares windows and outcomes at every prefix of the outage and shuffled input cases under both policies.

Run `npm ci` and `npm run test:browser` with Chrome installed to exercise the UI. GitHub Actions also tests the packed app and captures the rendered desktop and narrow layouts.

## License

[MIT](LICENSE)
