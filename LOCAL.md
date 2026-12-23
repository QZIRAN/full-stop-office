# Run Full Stop Office on loopback

[Overview](README.md) · [Twelve primitives](README.md#the-twelve-lessons) · [Cloud release checks](HOSTING.md)

The Node app serves the page and receives callbacks. The Inngest development engine runs separately. Local mode needs no login, signing key, event key, model service or public tunnel. This Windows guide uses PowerShell 7, Node 24, npm, Go 1.26.12 and tar. Initial dependency installation and source downloads require access to their respective registries or a verified local cache.

## Install the app

Start with a clean app directory and an empty, separate scratch directory. Use shells with no cloud credentials or custom Inngest API overrides. Leave `OFFICE_MODE` and `DEBUG` unset. From the app directory, install the full dependency set for testing.

```powershell
$app = $PWD.Path
npm ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE) { throw 'Install failed' }
npm test
if ($LASTEXITCODE) { throw 'Unit tests failed' }
```

The [unit tests](test/office.test.mjs) use temporary local resources with synthetic inputs. A rejected unsigned request is expected in the signature test. These tests can run without a development engine.

## Build the restricted engine

The original local setup used [Inngest v1.58.0](https://github.com/inngest/inngest/tree/v1.58.0) with modified bind addresses. Its main host flag alone leaves auxiliary listeners to check. See the upstream [gateway](https://github.com/inngest/inngest/blob/v1.58.0/pkg/connect/service.go#L448-L457), [executor](https://github.com/inngest/inngest/blob/v1.58.0/pkg/connect/grpc/grpc.go#L156-L160) and [port probes](https://github.com/inngest/inngest/blob/v1.58.0/pkg/devserver/ports.go#L118).

In the same shell, keep `$app` set and switch to the empty scratch directory. Place the [source archive](https://codeload.github.com/inngest/inngest/tar.gz/refs/tags/v1.58.0) there as `src.tgz` and the [recursive source tree](https://api.github.com/repos/inngest/inngest/git/trees/v1.58.0?recursive=1) as `tree.json`. The checksum below comes from the original local build. Stop and check the upstream version on any mismatch.

```powershell
$ErrorActionPreference = 'Stop'
if ((Get-FileHash src.tgz).Hash -ne '42D93D48B060E2C2F538FAF88FE62D8534BAC811A34325DA8BADEBA62DC10DE6') { throw 'Archive mismatch' }
tar.exe -xf src.tgz
if ($LASTEXITCODE) { throw 'Extraction failed' }
node "$app/tools/restrict.mjs"
if ($LASTEXITCODE) { throw 'Source verification failed' }
$env:GOTOOLCHAIN='local'
$env:GOPROXY='off'
$env:CGO_ENABLED='0'
$env:GOCACHE="$PWD/gocache"
$env:GOPATH="$PWD/gopath"
$env:APPDATA="$PWD/profile"
$env:LOCALAPPDATA="$PWD/profile"
go telemetry off
if ($LASTEXITCODE) { throw 'Could not disable Go telemetry' }
Push-Location inngest-1.58.0
New-Item -ItemType Directory -Force internal/embeddocs/website/pages/docs | Out-Null
'Offline build' | Set-Content internal/embeddocs/website/pages/docs/readme.md
go build -p=3 -buildvcs=false -mod=vendor -o ../loopback.exe ./cmd
if ($LASTEXITCODE) { throw 'Build failed' }
Pop-Location
```

[tools/restrict.mjs](tools/restrict.mjs) checks the pinned tree and selected source blobs before changing bind addresses in three Go files. The original build matched 14,780 blobs. The placeholder satisfies the Go embed directive for the missing documentation submodule. The build omits dashboard assets and keeps the engine’s workflow, retry, queue and scoring logic.

## Start the local pair

Use two clean shells in the **same scratch directory**. Check that TCP ports 18332 through 18336 are free. If occupied, leave the other processes alone and postpone the run. Set the following in **both** shells before changing directories. The profile path must point outside the app.

```powershell
$env:CI='true'
$env:DO_NOT_TRACK='true'
$env:INNGEST_NO_UPDATE_NOTIFIER='true'
$env:OTEL_SDK_DISABLED='true'
$env:INNGEST_DEV='1'
$env:INNGEST_BASE_URL='http://127.0.0.1:18333'
$env:INNGEST_CONFIG_DIR="$PWD/profile"
$env:APPDATA="$PWD/profile"
$env:LOCALAPPDATA="$PWD/profile"
```

In the first shell, start the restricted engine from scratch.

```powershell
./loopback.exe dev --host 127.0.0.1 --port 18333 --no-discovery -u http://127.0.0.1:18332/api/inngest --connect-gateway-port 18334 --connect-gateway-grpc-port 18335 --connect-executor-grpc-port 18336 --queue-workers 5
```

In the second shell, switch to the installed app directory and run `npm start`. Starting with a ready engine matters on restart because the app checks eligible pending sends as soon as it starts listening. Initial sync can be repeated once both processes are ready.

In a third shell, inspect all TCP listeners owned by the two processes, including any auxiliary ports. Proceed only if both expected processes are present and every listener is loopback-only. Stop only your own processes if a check fails.

```powershell
$owners = (Get-NetTCPConnection -State Listen -LocalPort 18332,18333 -ErrorAction Stop).OwningProcess
if (@($owners | Sort-Object -Unique).Count -ne 2) { throw 'Expected two local services' }
$listeners = Get-NetTCPConnection -State Listen | Where-Object OwningProcess -In $owners
$listeners | Select-Object LocalAddress,LocalPort
if ($listeners | Where-Object LocalAddress -NotIn '127.0.0.1','::1') { throw 'Non-loopback listener' }
$health = Invoke-RestMethod http://127.0.0.1:18332/health
if (!$health.ok -or $health.mode -ne 'local') { throw 'Expected local mode' }
Invoke-RestMethod -Method Put http://127.0.0.1:18332/api/inngest
$names = (Invoke-RestMethod http://127.0.0.1:18333/dev).functions.name
$expected = 'bundle-ballots','overtime','retirement','review','verify-employment'
if (Compare-Object $expected $names) { throw 'Unexpected function registration' }
$names
```

Open [Full Stop Office](http://127.0.0.1:18332/) with tab storage enabled. Use the served root page so the app can bind each new request to the database identity embedded in its HTML. Open **Inngest run details** to inspect the folder, votes and score.

## Exercise the workflow

Run these optional scripts from the installed app directory with the isolated local pair active. Keep other traffic off the engine. Choose fresh private output paths to avoid overwriting evidence.

- [Engine check](test/live.mjs) — `npm run verify -- ../engine.json` files three synthetic cases, withdraws one and separately injects an invalid internal mark. It inspects the registered functions, outcomes, run traces and score metadata. This script posts directly without the page’s database-bound key.
- [Browser check](test/browser.mjs) — `npm run browser -- ../screens "path/to/chrome"` requires an installed Chromium executable. Replace the quoted path with its actual location. It files three cases and checks keyboard access, reload, withdrawal, desktop and mobile layout, automated accessibility findings and 1800 × 1080 PNG output.

The two checks together use the full six-case rolling minute allowance on an empty database. Wait for previous admissions to age out before starting. The rolling daily limit is 40.

**Slow cases.** The engine script’s polling helper allows 40 seconds per call. The browser script waits 15 seconds for the fourth trail item and 30 seconds for retirement. Either script can stop while a case is still pending. Inspect the actual case and engine trace before drawing a conclusion. A folder must open before 45 seconds to qualify for up to 135 seconds from filing. The panel wait lasts up to 75 seconds and the separate overtime alarm sleeps 95 seconds from its own step. Normal cases move on as soon as three distinct votes arrive.

**Interrupted cases.** Keep the same tab and original `office.sqlite` for recovery. Reload checks an uncertain filing without creating a new one. For a replacement database, an old bound key returns 412. Start over only if a second application is intended. A local withdrawal can remain final even when the cancellation signal is unconfirmed. See [delivery limits](HOSTING.md#understand-the-failure-modes). Restarting this development engine can lose its queue independently of the app’s database.

Stop both private processes when done. Keep SQLite files, the scratch directory, executable, raw traces, keys and logs out of version control.

## Optional queue experiment

Use a separate empty restricted engine and a fresh scratch profile. Confirm ports 18432 through 18436 are available. Apply the same isolation settings to both shells with `INNGEST_BASE_URL` set to `http://127.0.0.1:18433`. Start the second engine with its own callback URL.

```powershell
./loopback.exe dev --host 127.0.0.1 --port 18433 --no-discovery -u http://127.0.0.1:18432/api/inngest --connect-gateway-port 18434 --connect-gateway-grpc-port 18435 --connect-executor-grpc-port 18436 --queue-workers 5
```

From the app directory in the other shell, run `node test/backlog.mjs ../backlog.json`. The [script](test/backlog.mjs) checks the configured URL, rejects unrelated functions, opens a temporary callback endpoint, registers four test functions, sends 28 events and records timings before closing the endpoint. Stop the separate engine afterward. Compare callback overlap and timing spread. Queue weights alone cannot predict stamp order.

## Independent evidence checks

Run these commands from the app folder after installing dependencies. Use the JSON produced by the engine check above.

```powershell
node tools/review.mjs
node tools/evidence.mjs ../engine.json
node tools/test-evidence.mjs ../engine.json
```

The first command runs the application and recovery suites in a new temporary copy with synthetic SQLite files. The next two use recorded data locally and send no requests. The report covers three distinct cases plus a deliberately invalid mark. Registered priority and throttle rules are checked separately from observed stamp order and gaps. Application run IDs, batches and actual scores must match the ledger. A complete report reflects this sample only. It cannot establish public availability, account balances or submission status.

## Unexpected receipt counts

The sample expects nine carbon copies and one deliberately bad mark. Keep the engine JSON private and inspect the counts before drawing conclusions. The live check now records both event time and receipt time. It checks the withdrawn case and the bad mark as well as both completed cases.

- A repeated pair means another row has both the same logical key and the same internal event ID.
- Extra IDs for a key count distinct internal IDs beyond its first. Shared IDs count the reverse mapping.
- A missing or malformed internal ID, a missing copy, a wrong event name, or an unexpected key also stops the check.

These checks use the complete captured list. A duplicate remains a failure even if the database shows only one final postcard. Check the actual retirement run and its score metadata separately. The row count cannot establish execution charges. Keep the original failed capture when retesting in a new engine.
