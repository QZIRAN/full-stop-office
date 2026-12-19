# Local engine, restricted to loopback

The app uses an official Inngest SDK and a local build of [Inngest v1.58.0](https://github.com/inngest/inngest/tree/v1.58.0). The release CLI’s main host flag does not restrict all auxiliary listeners in this version. See the [Connect gateway](https://github.com/inngest/inngest/blob/v1.58.0/pkg/connect/service.go#L448-L457), [executor](https://github.com/inngest/inngest/blob/v1.58.0/pkg/connect/grpc/grpc.go#L156-L160) and [port probes](https://github.com/inngest/inngest/blob/v1.58.0/pkg/devserver/ports.go#L118).

These instructions reproduce the local Windows development setup. Use a fresh scratch directory outside the app with no existing Inngest configuration, login or keys. Keep the engine private. Do not expose any developer ports. The separate [hosted mode](HOSTING.md) uses Inngest Cloud instead of a development engine.

## Build once

Use PowerShell 7, Go 1.26.12, Node 24 and tar. From the source folder set `$app = $PWD.Path`, then change to your fresh scratch directory. Fetch the [official source tarball](https://codeload.github.com/inngest/inngest/tar.gz/refs/tags/v1.58.0) as `src.tgz` and the [recursive GitHub tree](https://api.github.com/repos/inngest/inngest/git/trees/v1.58.0?recursive=1) as `tree.json`. The archive hash below was observed for this release. Stop on a mismatch and verify the upstream version before proceeding.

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
Push-Location inngest-1.58.0
New-Item -ItemType Directory -Force internal/embeddocs/website/pages/docs | Out-Null
'Offline build' | Set-Content internal/embeddocs/website/pages/docs/readme.md
go build -p=3 -buildvcs=false -mod=vendor -o ../loopback.exe ./cmd
if ($LASTEXITCODE) { throw 'Build failed' }
Pop-Location
```

The helper checks 14,780 source blobs in this version, then changes the network bind addresses in three Go files. The archive lacks the documentation submodule, so the build uses one placeholder for the Go embed directive. No dashboard assets are built. Workflow execution, queuing, GraphQL, retries and scoring code are unchanged.

## Start the local pair

In two clean shells, use the same scratch profile and the settings below. Ensure TCP ports 18332–18336 are free. Do not stop other processes. Turn off discovery, telemetry and update checks. Leave DEBUG unset.

```powershell
$env:CI='true'
$env:DO_NOT_TRACK='true'
$env:INNGEST_NO_UPDATE_NOTIFIER='true'
$env:OTEL_SDK_DISABLED='true'
$env:INNGEST_DEV='1'
$env:INNGEST_BASE_URL='http://127.0.0.1:18333'
$env:INNGEST_CONFIG_DIR="$PWD/profile"
```

Start `npm start` from the installed app directory. In the scratch directory run the restricted binary.

```powershell
./loopback.exe dev --host 127.0.0.1 --port 18333 --no-discovery -u http://127.0.0.1:18332/api/inngest --connect-gateway-port 18334 --connect-gateway-grpc-port 18335 --connect-executor-grpc-port 18336 --queue-workers 5
```

Use a third shell to confirm the app and engine only listen on loopback, then sync and check for five functions.

```powershell
$owners = (Get-NetTCPConnection -State Listen -LocalPort 18332,18333).OwningProcess
Get-NetTCPConnection -State Listen | Where-Object OwningProcess -In $owners | Select-Object LocalAddress,LocalPort
Invoke-RestMethod -Method Put http://127.0.0.1:18332/api/inngest
(Invoke-RestMethod http://127.0.0.1:18333/dev).functions.name
```

Visit [Full Stop Office](http://127.0.0.1:18332/). Stop both private processes when finished. The local engine has no persisted queue across restarts. Local SQLite records are disposable synthetic data. Never commit the database, keys, engine executable, scratch directory or raw server logs.

## Optional queue experiment

Use a second, empty loopback-only engine. The test verifies the engine’s configured URL and refuses to run alongside the office functions. Check ports 18432–18436 are free. Use the same isolation settings as above with a fresh profile and `INNGEST_BASE_URL=http://127.0.0.1:18433`.

```powershell
./loopback.exe dev --host 127.0.0.1 --port 18433 --no-discovery -u http://127.0.0.1:18432/api/inngest --connect-gateway-port 18434 --connect-gateway-grpc-port 18435 --connect-executor-grpc-port 18436 --queue-workers 5
```

From a second shell in the app directory, run `node test/backlog.mjs ../backlog.json`. The script opens one temporary loopback callback endpoint, registers four single-step fixture functions, sends 28 events in total, reads engine traces and closes the endpoint. Stop only the separate test engine afterward. Queue order varies. Compare spread and overlap, never assume priority means strict order.
