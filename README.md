# Full Stop Office

A comma has kept sentences going for 40 years. Give it a period of rest.

[Run locally](#run-locally) · [Find all twelve primitives](#the-twelve-lessons) · [Check the tests](#inspect-the-work) · [See the original recording](#original-local-recording)

## For judges

Press **Retire this comma**. Three carbon copies land in one tray. Payroll checks the comma’s record. Tail, Breath and Next Word share a stamp, cast three votes and staple them together. After one last paid pause, the comma becomes a period. Save its farewell as a seaside postcard, or withdraw a pending application to let the comma keep its tail.

The paper trail shows timestamps and Inngest run IDs. Open the technical details to see the vote batches and how well the farewell fits. Choose from three sentences. There’s no text to enter.

**Release status.** This candidate is pending public deployment. The [Build-a-thon](https://www.inngest.com/12-days-of-workflows#build-a-thon) requires a public source repository and a working HTTPS address where judges can trigger a fresh workflow. The [public repository](https://github.com/QZIRAN/full-stop-office) contains the earlier baseline. Verify the release source and live app together before [submitting](https://www.inngest.com/12-days-of-workflows#submit).

## Run locally

Use Node 24 and npm. The app runs with the pinned Inngest SDK 4.28.1 and a separate loopback-only development engine. No cloud account, API keys or inference service are needed locally.

1. Install with `npm ci --ignore-scripts --no-audit --no-fund`. Keep the lockfile and both OpenTelemetry overrides.
2. Follow [LOCAL.md](LOCAL.md) to prepare the restricted engine, start the app with `npm start` and confirm all five functions are registered.
3. Open [the office](http://127.0.0.1:18332/) with tab storage enabled. Keep both processes running. The page needs a live workflow to retire the comma.

## The twelve lessons

[flows.mjs](flows.mjs) registers five functions. The [official course](https://github.com/inngest/12-days-of-workflows) provides the lesson sequence.

| Day | Primitive | Where to look |
| --- | --- | --- |
| 1 | Durable steps | `retirement` checkpoints `one-folder`, `award-break` and `stamp-period` with `step.run`. |
| 2 | Fail fast | [inspect](office.mjs) throws `NonRetriableError` for an invalid mark, choice or case ID. |
| 3 | Invoke | `ask-payroll` invokes `verify-employment` and uses its returned sentence. |
| 4 | Wait for event | `listen-for-staple` waits up to 75 seconds for `stop/panel.cleared` with the same case ID. The final check requires all three desks. |
| 5 | Sleep and cancel | The last paid pause lasts two seconds. A separate `overtime` run sleeps 95 seconds. Closure or withdrawal cancels that alarm. |
| 6 | Concurrency keys | `review` permits one active step per case using `event.data.id`. |
| 7 | Throttling | `review` requests one run start per second per case with burst one. Individual stamp times can be closer together. |
| 8 | Debounce | `copies` creates three distinct event IDs. `retirement` uses a one-second quiet period with a three-second maximum for the shared case. |
| 9 | Fan-out | `call-the-panel` sends three review requests and one overtime event. |
| 10 | Priority | `review` uses `event.data.priority`. Breath gets +45, Next Word +15 and Tail +0 seconds of queue weight. Voting order can vary. |
| 11 | Batching | `bundle-ballots` groups up to three votes per case for up to three seconds. `check-quorum` combines distinct desks across split batches. |
| 12 | Agent Evals | `group.experiment` gives two prewritten farewells equal weight. `client.score.experiment` records whether the chosen text fits 36 characters. |

The scoring step attaches the run-scoped experiment score to its Inngest checkpoint. A retry before that checkpoint can call the SDK again. A resumed run may reuse its own saved score result.

The next step checks the deadline once and saves the local evaluation and final stamp together in one SQLite update with a shared timestamp, committed as one PostgreSQL transaction in cloud mode. If an older release already saved a matching evaluation, the original run can finish a pending case without duplicating that entry. A retry can also confirm its own completed stamp. The local update and the Inngest checkpoint are separate, so these checks do not guarantee exactly-once delivery or billing. Switch releases only with no pending cases.

The [experiment](https://www.inngest.com/docs/agent-evals/experiments) measures line length. A longer farewell simply wraps to another line.

## Boundaries

**How long should I wait?** After 15 seconds, the page shows the applicable limit. An application has 45 seconds to open a folder. Only a folder recorded before that cutoff extends the local deadline to **135 seconds total from filing**. The panel wait and overtime alarm start at their own steps and may close the case sooner. A complete vote advances immediately. A late workflow write or cleanup pass enforces expiry even if the tab is closed.

**What if the paper trail stops updating?** After a pending case has appeared, the page retries a temporarily interrupted status check twice, after 1.5 and 3 seconds. Only that case is read. A successful check restores normal polling. If both attempts fail, press **Check status**. Rate limits and server requests to wait require a manual check. A withdrawal is never repeated by the page.

**What if the receipt goes missing?** The page saves the choice and a random key bound to the database before sending. Reloading the same tab checks the original. If the original database is still present, **Retry same application** can finish an unsent request or retrieve an existing filing. If a replacement database rejects the key with HTTP 412, the original may still finish. **Start over** prepares a separate application. **File new application** sends it. Lost records cannot be recovered from a new database.

**What happens to a completed postcard if the office restarts?** If this tab received the final stamp and the server later returns a missing case, you can still save a local copy during the original 15-minute window. The page labels it as a local copy and shows no approval or case history. The exported picture keeps its original design. This is a keepsake, not proof of filing. The tab stores the existing case ID, sentence choice, farewell style and creation time in session storage. Starting over clears the copy. Keep the tab open and allow storage. This cannot recover a pending request, a withdrawn case, a lost server record or a postcard the tab never received. Download the picture before closing the tab.

**What if I withdraw?** A pending case closes locally first. An unconfirmed cancellation returns HTTP 503. With the same database, automatic retries, repeat withdrawal requests and restart recovery share a limit of three application-level send attempts. Confirmation stops retries. A final stamp cannot overwrite a withdrawal, and withdrawal cannot undo a completed retirement.

[server.mjs](server.mjs) accepts one JSON choice field within 64 bytes. The local SQLite file or the pinned PostgreSQL store admits six cases per rolling minute and 40 per rolling day. Records last 15 minutes and filing-key digests last one day. Engine trace retention is separate. See [hosting and delivery limits](HOSTING.md) for restart behavior, legacy clients and spending safeguards.

## Inspect the work

| From the installed app directory | What it checks |
| --- | --- |
| `node tools/review.mjs` | Run 73 regression checks in a fresh scratch folder. No engine required. |
| `node tools/evidence.mjs ../engine.json` | After the engine check, reconcile all twelve lessons with the recorded rules, event IDs, steps, ballots and scores. |
| `node tools/test-evidence.mjs ../engine.json` | Check twelve altered copies in memory. Each must fail reconciliation. The input file is unchanged. |
| `npm test` | Unit and loopback HTTP tests, including rejection of an unsigned cloud callback. No engine required. |
| `npm run verify -- ../engine.json` | Local engine traces for two retirements, one withdrawal and an invalid internal mark. |
| `npm run browser -- ../screens "path/to/chrome"` | Keyboard access, reload, withdrawal, PNG export, layout and automated accessibility checks with an installed Chromium executable. |

The last two scripts each file three cases. Use an isolated local engine and fresh output paths. The [local guide](LOCAL.md) explains the scripts’ shorter timeouts and how to inspect a slow case.

## Original local recording

**Historical baseline [4b51209](https://github.com/QZIRAN/full-stop-office/commit/4b51209adc30547a04a9ec2a9be06e8b0fbb9731).** The [25-second video](https://raw.githubusercontent.com/QZIRAN/full-stop-office/4b51209adc30547a04a9ec2a9be06e8b0fbb9731/media/full-stop-office.mp4) shows a real local run that retired the comma in 9.19 seconds. The [postcard](https://raw.githubusercontent.com/QZIRAN/full-stop-office/4b51209adc30547a04a9ec2a9be06e8b0fbb9731/media/1366-postcard.png) and [mobile screenshot](https://raw.githubusercontent.com/QZIRAN/full-stop-office/4b51209adc30547a04a9ec2a9be06e8b0fbb9731/media/390-ready.png) came from separate local checks. These artifacts predate the recovery and deadline changes. They provide no measurement of this candidate or a hosted service.

![Original postcard showing a retired period on the beach](https://raw.githubusercontent.com/QZIRAN/full-stop-office/4b51209adc30547a04a9ec2a9be06e8b0fbb9731/media/1366-postcard.png)

### What the local queue actually did

In a separate **original baseline** run, Next Word stamped first, Tail followed 223 ms later and Breath followed after another 528 ms. The timestamps measure step starts after queueing and HTTP dispatch.

The original [backlog experiment](test/backlog.mjs) held one slot for 2.5 seconds and then measured six queued stamps per group. Each occupied the slot for 100 ms. The shared key had zero overlapping callback intervals in all four groups.

| Controls beyond keyed concurrency | Observed weights in stamp order | First to last stamp start |
| --- | --- | --- |
| None | 0, 15, 15, 0, 45, 45 | 749 ms |
| Priority | 15, 0, 45, 45, 15, 0 | 751 ms |
| Throttle | 45, 15, 0, 0, 15, 45 | 3,150 ms |
| Priority and throttle | 15, 0, 15, 45, 45, 0 | 3,147 ms |

Some throttled stamps began only 146 ms apart. These observations establish neither a fixed gap nor a strict order. [Repeat the experiment locally](LOCAL.md#optional-queue-experiment).

## Credits

The [MIT license](LICENSE) covers original project materials only. Dependencies, fonts and third-party tools retain their own licenses.

OpenAI Codex assisted with the concept, implementation, original SVG illustrations, tests and documentation. Inngest provides the SDK and workflow engine. The app serves Fraunces, DM Sans and IBM Plex Mono locally from Fontsource packages. It uses no course artwork or holiday-card code.
