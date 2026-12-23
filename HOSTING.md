# Hosting Full Stop Office

[Overview](README.md) · [Local setup](LOCAL.md) · [Deployment template](render.yaml.example)

This is a release checklist for a single Node service plus Inngest Cloud. The candidate has no verified public deployment. The [Build-a-thon form](https://www.inngest.com/12-days-of-workflows#submit) needs both a public GitHub repository and an HTTPS app that lets a judge start a real workflow. Keep the interactive URL and the SDK callback URL distinct. Judges visit the root page.

## Check cost exposure first

Keep the project local unless the owner authorizes release and verifies **zero additional spend** for both services. The template is inert. Leave it named `render.yaml.example` during review.

- Check the actual workspace, plan, billing settings and remaining allowances against [Render Free](https://render.com/docs/free), [Inngest pricing](https://www.inngest.com/pricing) and [Agent Evals limits](https://www.inngest.com/docs/agent-evals/limits). Include shared usage, builds, instance hours, bandwidth, events, executions, retries and scores. One filing can consume many billable units.
- Require provider controls that stop usage before any charge. An included score allowance can differ from a hard cap. Decline billing activation, card requirements, paid trials, pay-as-you-go overages, automatic upgrades and paid infrastructure. If the accounts cannot prevent charges, stop before deployment.
- Plan for one free web service with automatic deployments disabled. Use one dedicated Free Render Postgres instance in the same region. The web host can discard all local files. No extra workers, paid disk, paid domain, synthetic keep-alive traffic or model service is needed. Do not run load tests against a public environment.

## Prepare the store before starting the web process

[Free database limits](https://render.com/docs/free) include one active database per workspace, 1 GB and 30 days after creation. There are no backups. Verify the review window fits and stop if a paid upgrade would be needed. An expired database cannot be used here. Keep automatic upgrades off. Restrict external access and use the [same-region internal database URL](https://render.com/docs/postgresql-creating-connecting) from the service environment. Keep the URL in the host’s secret manager. This example expects an internal PostgreSQL URL with no query string. The blueprint does not provision the database.

### First deployment on a Free web service

Free web services currently lack [a shell and one-off jobs](https://render.com/docs/free). The [pre-deploy command](https://render.com/docs/deploys) also requires a paid service. Use two separate deployments on the same service if the checks above pass. Use the Dashboard manually, with the same reviewed commit, no preview environment, no shared secret group, and no auto-deploys. The example blueprint only describes the final state.

1. Confirm a new, dedicated, empty database. Disable external access. Confirm the short internal database hostname, database name, owner permissions and private network in the Dashboard. This release requires the short dpg- hostname with no domain suffix, a lowercase database name containing letters, digits or underscores, and a plain internal URI, optionally specifying port 5432. It does not request TLS by default on this private link. Render describes [optional internal TLS and its certificate limits](https://render.com/docs/postgresql-creating-connecting). If the connection policy needs verified TLS, stop and validate a suitable deployment first. Keep certificate checks enabled. Never use an external URL for this setup.
2. Use the build command, runtime, instance count and health path below. Override the Start Command with `node setup.mjs --first-start`. Set `OFFICE_MODE=setup`, the private `OFFICE_DATABASE_URL`, and `OFFICE_SETUP_TARGET` equal to the independently confirmed hostname and database name joined by one slash. For example, `dpg-example-a/office_trial`. On the local machine run `node setup.mjs --deadline` with the production dependencies installed. Put the millisecond timestamp in `OFFICE_SETUP_UNTIL`. Submit within that 30-minute window. Leave the store ID and all INNGEST_ variables unset.
3. The setup process verifies the target again inside the transaction. It refuses existing user tables, sequences or views. The operator must still confirm the database is dedicated. A ledger and a separate marker are committed atomically. A second transaction checks the new ledger before the server starts. The private service log prints the non-secret UUID as `OFFICE_STORE_ID`. Keep it for step 4. Only GET /health responds successfully, with mode setup. No HTTP request performs setup. The listener uses the host's [assigned port](https://render.com/docs/web-services) and [health check](https://render.com/docs/health-checks).
4. Switch promptly. Leave the database URL unchanged. Set the recorded `OFFICE_STORE_ID`, change `OFFICE_MODE` to cloud, remove both OFFICE_SETUP_ variables, and configure the two application keys and settings below. Use [Save only](https://render.com/docs/configure-environment-variables) for the environment changes. Change the Start Command to `npm start` and deploy the same revision with the new configuration. Restart alone reuses the previous settings. Wait for mode cloud and the expected backend fingerprint before syncing Inngest.
5. If the first process is interrupted, check the private logs before acting. A second setup run will refuse an initialized store. If the ID is missing, a deployment fails or a table is missing, stop and inspect the original store. Never recreate or empty it to clear errors. The normal server rejects leftover setup settings. Do not submit a setup URL.

### Local checks

Use a fresh loopback PostgreSQL database named trial followed by digits, on a nondefault port. Set OFFICE_DATABASE_URL in this test environment only. Run `node test/setup.mjs` and `node test/postgres.mjs` in **different**, disposable databases. Both tests deliberately damage their own test tables. The setup test uses an artificial Render target string and routes the database connection to loopback. The HTTP tests bind to loopback. Never use production data or keys. The standalone `node database.mjs --initialize` helper is for local tests and refuses Render environments.

## Configure one service

Use an authorized release revision with the matching [lockfile](package-lock.json). Keep credentials, SQLite files, logs and raw test captures out of the source. Use one process in a writable working directory. Review the [web service requirements](https://render.com/docs/web-services) before provisioning.

| Setting | Required value or check |
| --- | --- |
| Runtime | Node 24.22.3 as pinned in the template |
| Build | `npm ci --omit=dev --ignore-scripts --no-audit --no-fund` |
| Start | `npm start` |
| Process | `OFFICE_MODE=cloud`, `OTEL_SDK_DISABLED=true`, host-assigned `PORT` |
| Canonical origin | The host’s [RENDER_EXTERNAL_URL](https://render.com/docs/environment-variables) or one existing verified `PUBLIC_ORIGIN` override. Use lowercase HTTPS with no path, explicit port or trailing slash. |
| Secrets | Set `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` from the same dedicated [Inngest environment](https://www.inngest.com/docs/platform-and-operations/keys-and-access) in the host’s secret settings. Both template entries use `sync: false`. |
| Unset | `INNGEST_DEV`, `INNGEST_BASE_URL`, `INNGEST_API_BASE_URL`, `INNGEST_EVENT_API_BASE_URL` |
| Health | `GET /health` must report `ok: true` and `mode: "cloud"`. The backend field identifies the five runtime modules at startup. Compute SHA-256 for server.mjs, office.mjs, flows.mjs, durable.mjs and database.mjs in that order, concatenate the five lowercase hex digests and hash the resulting ASCII bytes with SHA-256. Verify the actual deployment commit and dependency lock separately. The [health check](https://render.com/docs/health-checks) must use the configured host. |

Keep key values out of frontend code, shell history, screenshots and logs. Never publish the development engine, dashboard, GraphQL, a tunnel or an unsigned callback. The production app serves the page, case API and the SDK endpoint on the assigned port.

## Understand the failure modes

Cloud startup requires both a dedicated PostgreSQL database and its pinned store ID. Local development defaults to one SQLite file. One locked PostgreSQL document holds six short-lived tables. Each operation restores an in-memory Ledger, runs a synchronous callback, and commits changes before returning. No network dispatch occurs inside that transaction. This design favors simple recovery at 40 filings per day. It serializes access and is unsuitable for high throughput. The engine orchestrates five functions separately. A database commit cannot guarantee delivery to an external service. A simultaneous loss of both the database and host data cannot be recovered from engine traces.

| Scenario | Expected behavior |
| --- | --- |
| Same database, receipt missing | A reload checks the existing intent. A manual retry uses the same key. The original case wins even when the admission quota is full. |
| Same database, interrupted first send | At startup, only a marked pending case with just the filing entry and age under 45 seconds qualifies for one resend. It reuses the three copy IDs. A send error before the workflow opens its folder marks the case failed. If the folder was already recorded in time, the case keeps running. A completed case keeps its postcard. A missing receipt cannot reverse a withdrawal. |
| New database | A database-bound key from the old page returns HTTP 412 before admission. The original may still finish. Explicitly starting over prepares a separate application. No historical cases or quotas transfer. |
| Old clients or backups | The updated page only looks up saved legacy keys. Plain UUID and unkeyed API clients lack database replacement protection. A snapshot retaining the same database identity can hide lost rows. |
| Withdrawal | A pending case becomes locally withdrawn in the transaction recording the cancellation. Unconfirmed delivery returns 503. Two possible automatic retries follow failures after about 750 ms and 1,500 ms. Concurrent requests share the in-flight attempt. Repeat DELETEs and restarts consume the same three-attempt budget. |
| Exhaustion | The local withdrawal stands. Unconfirmed DELETEs still return 503 until case cleanup. The server never reopens a completed case. |

Application attempts reuse event IDs. SDK network retries and remote processing have separate semantics. Lost acknowledgements can result in duplicate delivery. The local six-per-minute and 40-per-day limits apply per SQLite file. They cannot enforce a spending limit. A new request that reaches a rolling limit receives HTTP 429 and a Retry-After value rounded up to whole seconds. The longer active wait applies. This is the earliest possible opening, not a reservation. No automatic resend takes place. Existing keys can still retrieve their own records. If a previous send was uncertain, keep the original tab and check that request before starting another. Case records age out after 15 minutes, filing digests after one day. Inngest may retain traces separately.

## Verify before submission

1. Confirm the release commit is anonymously readable and corresponds to the deployed code. Inspect the [inert template](render.yaml.example) and actual resource preview again. Confirm the no-spend controls remain in force.
2. [Sync the app](https://www.inngest.com/docs/platform-and-operations/apps-and-syncs) at the canonical HTTPS origin plus `/api/inngest`. Check for `retirement`, `verify-employment`, `review`, `bundle-ballots` and `overtime`. Verify signed execution succeeds and unsigned execution is rejected.
3. In a signed-out session, open the public root URL and start one case. Match its fresh run ID, three distinct votes, experiment score and overtime cancellation with the engine. Reopen the same tab’s case and save the PNG. Use a separate pending case to check withdrawal and engine cancellation. Check a cold start within the verified free allowances.
4. Before using the [official submission form](https://www.inngest.com/12-days-of-workflows#submit), verify the two public URLs again. A recording or localhost address cannot serve as the live entry. The entrant must supply their own details and confirm the twelve primitives.
5. Suspend intake if usage approaches a limit, traffic is abnormal or verification fails. Retire the service and revoke dedicated credentials after judging.

## Check the provisioned ledger

After cutover, compare the single X-Office-Store response header on a successful cloud GET /health with both the setup log and the data-store value on the home page. The value is the same public UUID already rendered on that page. Stop on missing, repeated or inconsistent values. Check the backing database in the provider console too. A copied ledger can retain the same UUID. A healthy sample cannot prove every request used the same instance.

## Callback transport

Preserve the original request body, signature headers, query string and Host when using a proxy. The Inngest endpoint accepts both a fixed length and HTTP/1.1 chunked framing up to 256 KiB of decoded body bytes. The separate filing route accepts a fixed length or chunked JSON, counting at most 64 body bytes after decoding the HTTP framing. Forward the browser’s origin, idempotency key and content type unchanged. Run a filing and a same-key retry before sharing the link. The Inngest SDK checks signatures on its own callback route. Confirm a signed sync, completion and withdrawal on the actual host before opening the service to judges. A local relay test alone cannot confirm a hosting provider's behavior.
