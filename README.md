# Full Stop Office

A comma has kept sentences going for 40 years. Give it a period of rest.

## For judges

[Watch or download the 25-second local run](https://raw.githubusercontent.com/QZIRAN/full-stop-office/main/media/full-stop-office.mp4) · [Download the postcard](https://raw.githubusercontent.com/QZIRAN/full-stop-office/main/media/1366-postcard.png) · [Mobile view](https://raw.githubusercontent.com/QZIRAN/full-stop-office/main/media/390-ready.png)

![A retired period on the beach sends a postcard that reads “You’ve done enough for today.”](media/1366-postcard.png)

[Run it locally](#run-locally) · [Find all twelve primitives](#the-twelve-lessons) · [Check the tests](#inspect-the-work) · [See measured queue behavior](#what-the-local-queue-actually-did)

The video shows a real local Inngest run. Its comma retired in 9.19 seconds. The images come from separate local checks. The public interactive deployment is still pending.

## Try the workflow

Press **Retire this comma**. Three copies land in one tray. Payroll verifies the applicant. Breath, Tail and Next Word share a stamp, cast three votes and staple them together. One last paid pause later, the sentence ends. The retired period sends a seaside postcard you can save as a PNG.

The default sentence is “You’ve done enough for today,”. Two other files are available. Withdraw a pending case to keep its tail. Reloading the tab resumes the same case if its record still exists. The paper trail shows the server's timestamps and Inngest run IDs.

## Run locally

Use Node 24, npm and a dedicated, loopback-only Inngest Dev Server from v1.58.0. No account or model keys are required locally.

1. Install with `npm ci --ignore-scripts --no-audit --no-fund`. Keep the pinned SDK and the two OpenTelemetry compatibility overrides in the lockfile.
2. Start `npm start` in a clean local environment without cloud credentials. The app binds to 127.0.0.1 on port 18332. The SDK targets 127.0.0.1 on port 18333.
3. Follow [the local engine guide](LOCAL.md) to run the isolated development engine. Use its explicit sync check before submitting a case.
4. Visit [the office](http://127.0.0.1:18332/) and press the red button. The workflow needs a running engine throughout. There is no replay mode.

## Inspect the work

- `npm test` runs the policy, persistence and HTTP checks without a running engine. The negative signature test intentionally logs a rejection.
- `npm run verify -- engine.json` sends three synthetic cases and one deliberately invalid internal mark to the isolated local engine. It reads actual runs, event IDs, experiment metadata, cancellation and a non-retriable failure from the local GraphQL API. Keep other traffic off this test instance. Expect two retirements and one withdrawal.
- `npm run browser -- screens "path/to/chrome"` uses an isolated browser profile and an installed Chromium executable. It checks keyboard navigation, restore on reload, withdrawal, PNG export, layout and axe results. It only allows the local application origin for page requests.
- Each integration suite admits three cases. Allow one minute after six admissions. Keep local evidence outside public assets.

## The twelve lessons

All functions below are in [flows.mjs](flows.mjs). The database holds the short-lived display record and admission counters. Inngest coordinates the work.

| Day | Primitive | Role |
| --- | --- | --- |
| 1 | Durable steps | `retire` checkpoints the folder, decision, and final stamp. Duplicate writes are ignored. |
| 2 | Fail fast | `inspect` in [office.mjs](office.mjs) throws `NonRetriableError` for ineligible marks. The browser can only submit one of three choices. |
| 3 | Invoke | `retire` invokes `clerk` and uses the returned sentence. |
| 4 | Wait for event | `listen-for-staple` waits for the matching case ID, with an 18-second timeout. |
| 5 | Sleep and cancel | `retire` sleeps two seconds. `clock` sleeps 30 seconds unless closure or withdrawal cancels it. |
| 6 | Concurrency keys | `reviewer` permits one active step per case. Other cases have separate keys. |
| 7 | Throttling | `reviewer` requests a rate of one start per second per case with burst one. Observed step starts can be closer together. |
| 8 | Debounce | `copies` creates three delivery IDs. `retire` waits one quiet second for the shared case. |
| 9 | Fan-out | `call-the-panel` emits three review requests and one overtime timer. |
| 10 | Priority | Queue weights are +45 seconds for Breath, +15 for Next Word and +0 for Tail. This does not guarantee a voting order. |
| 11 | Batching | `bundle` receives up to three ballots for one case. Slow, split batches can still reach quorum. |
| 12 | Agent Evals | `pension-note` chooses one of two writing styles using `group.experiment`. The SDK credits a Boolean 36-character fit score to that variant via `client.score.experiment`. |

The outcome is deliberately narrow. A longer farewell wraps to a second line. The score measures fit, not writing quality. Both notes are prewritten, so the experiment needs no inference service. See the [course](https://github.com/inngest/12-days-of-workflows) and [current experiment API](https://www.inngest.com/docs/agent-evals/experiments).

### What the local queue actually did

The registered throttle controls run admissions. The timestamp of a later `stamp` step also reflects queue dispatch, contention and HTTP execution. In the recorded “today” case, Next Word stamped first, Tail followed 223 ms later and Breath followed after another 528 ms. The workflow trusts the three distinct votes regardless of arrival order.

An [isolated backlog check](test/backlog.mjs) held one slot for 2.5 seconds, then measured six queued synthetic stamps for each configuration. Each step occupied its slot for 100 ms. All four groups had zero overlapping callback intervals for the shared key.

| Registered controls in addition to keyed concurrency | Observed weights in stamp order | First to last stamp start |
| --- | --- | --- |
| None | 0, 15, 15, 0, 45, 45 | 749 ms |
| Priority | 15, 0, 45, 45, 15, 0 | 751 ms |
| Throttle | 45, 15, 0, 0, 15, 45 | 3,150 ms |
| Priority and throttle | 15, 0, 15, 45, 45, 0 | 3,147 ms |

The metered samples took longer overall, with individual gaps as short as 146 ms. This single local sample does not establish a reliable scheduling advantage for higher weights or predict cloud timing. See [local reproduction](LOCAL.md).

## Boundaries

The API accepts one JSON field up to 64 bytes in total. A randomly generated case capability travels in a request header and session storage. The page has no listing endpoint or arbitrary event editor. Each SQLite database admits six filings per rolling minute and 40 per rolling day. Cases expire after 15 minutes. A lost callback closes a pending file after 45 seconds on the next pruning pass. Inngest trace retention is separate.

This is a single-process demo. SQLite must stay with that process. Ephemeral hosting can lose both the projection and quota counters on restart. [Hosting notes](HOSTING.md) describe the tradeoffs and checks required before making it public.

## Credits

The [MIT license](LICENSE) covers original project materials only. Dependencies, fonts and third-party tools retain their own licenses.

Built with assistance from OpenAI Codex for concept development, implementation, original SVG illustration, tests and documentation. Inngest provides the SDK and workflow engine. Fraunces, DM Sans and IBM Plex Mono are self-hosted from Fontsource packages under their bundled licenses. The project uses no course artwork or holiday-card code.
