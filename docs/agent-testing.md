# Agent testing guide

Commands below use PowerShell and run from the repository or approved worktree
root. This is the current testing runbook; documents under `docs/superpowers/`
describe historical designs, not proof that the current checkout passes.

## 1. Preflight

```powershell
git worktree list
git status --short
Get-Content .nvmrc
node --version
```

Use the Node major in `.nvmrc` (22), including when reusing another worktree's
`node_modules`. A `better-sqlite3` ABI error can mean the shell chose the wrong
Node version, not that dependencies need rebuilding. Install dependencies only
when the manifest changed or a required dependency is actually missing.

Before editing, confirm which worktree is approved. Do not edit on `main`, stage
unrelated untracked files, stop someone else's listener, or run local startup
wrappers without checking whether they kill existing services.

## 2. Isolated automated regressions

Set `DATABASE_PATH` **before** the test process starts. Precreate the empty file:
`server/modules/database/connection.ts` copies the legacy database when a target
does not exist. Do not use a live app database or assume `:memory:` avoids this
filesystem migration.

```powershell
$previousDatabasePath = $env:DATABASE_PATH
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('cloudcli-tests-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
$env:DATABASE_PATH = Join-Path $scratch 'auth.db'
New-Item -ItemType File -Path $env:DATABASE_PATH | Out-Null
try {
    node node_modules\vitest\vitest.mjs run `
        server\copilot-sdk.test.js `
        server\fork-session.test.js `
        server\session-titles.test.js `
        src\components\chat\hooks\useChatRealtimeHandlers.test.ts
    if ($LASTEXITCODE -ne 0) { throw 'Copilot regressions failed' }
} finally {
    $env:DATABASE_PATH = $previousDatabasePath
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
```

The SDK suite mocks Copilot: it does not prove that the installed runtime,
authentication or a live model works. For scheduled-task integration, use the same
isolated-database wrapper with `server\scheduled-tasks\runner.test.js`. The focused
provider/abort cases can be selected with:

```powershell
node node_modules\vitest\vitest.mjs run server\scheduled-tasks\runner.test.js `
    --testNamePattern 'aborts Copilot|uses the task provider when replacing|keeps cancelling the original provider'
```

Run the relevant checks after code changes:

```powershell
npm run typecheck
node node_modules\eslint\bin\eslint.js server\copilot-sdk.js server\copilot-sdk.test.js `
    server\index.js src\components\chat\hooks\useChatRealtimeHandlers.ts `
    src\components\chat\hooks\useChatRealtimeHandlers.test.ts
git diff --check
```

Use `npm test` and `npm run lint` for broader coverage when the change warrants
it. Reproduce suspected pre-existing failures on unchanged `main` with the same
runtime and isolated test setup. Record the exact failing names and baseline;
do not silently add skip filters or describe a partial run as a green full suite.
On a shared machine, use `--maxWorkers=2` to bound Vitest concurrency if the same
filesystem tests exceed their timeout under load. Re-run the same selectors;
do not silently skip them or increase global timeouts.

## 3. Start an isolated preview

Choose free backend/frontend ports. The examples use `3012` and `5202`; they are
not reserved. Check listeners first and fail rather than letting Vite silently
move to another port:

```powershell
$occupied = Get-NetTCPConnection -State Listen |
    Where-Object { $_.LocalPort -in @(3012, 5202) }
if ($occupied) { throw 'Preview ports are occupied; select different ports' }
```

Create a dedicated database directory outside the repository. Either precreate
an empty `auth.db` as above and register a test account, or take an approved,
consistent SQLite online backup of the existing app database to retain login
and history. Do not copy just the main file of a running WAL database, and do
not point both servers at the live app database.

Set the following **inside the process/session that launches both services**.
`$previewDirectory` must be the dedicated directory containing the prepared
`auth.db`; keep it until the preview is stopped.

```powershell
$env:COPILOT_CLI_PATH = $null
$env:SERVER_PORT = '3012'
$env:VITE_PORT = '5202'
$env:HOST = '127.0.0.1'
$env:DATABASE_PATH = Join-Path $previewDirectory 'auth.db'
$env:SCHEDULED_TASKS_ENABLED = '0'
$env:PII_PROXY_PORT = '18091'
$env:WS_LOG_FILE = Join-Path $previewDirectory 'websocket.log'
if (-not (Test-Path -LiteralPath $env:DATABASE_PATH)) { throw 'Prepare the preview database first' }
node node_modules\concurrently\dist\bin\concurrently.js --kill-others --names backend,frontend `
    'npm run server:dev' 'npm run client -- --strictPort'
```

This command reuses an **already healthy, approved** PII proxy on `18091`; check
that listener first. If none exists, start a dedicated proxy using
`npm run pii-proxy` with a free `PII_PROXY_PORT` and wait for it with
`node scripts\wait-pii-proxy.js`. Preserve any required, approved provider
configuration without logging credentials.

Do not blindly run `npm run dev` for a second instance: it hardcodes the proxy
port to `18091` and starts another proxy. `SCHEDULED_TASKS_ENABLED=0` prevents
automatic scheduler ticks; it does not make manual task execution or provider
tools read-only.

For a persistent Windows preview, prefer native tmux on socket `copilot` with
a unique session name, for example `cloudcli-preview`. Put the launch setup in
that session, not only in the calling shell: an existing tmux server can retain
older environment overrides. Give the user both monitoring commands:

```powershell
tmux -L copilot attach -t cloudcli-preview
tmux -L copilot capture-pane -pt cloudcli-preview -S -80
```

An isolated app database does **not** isolate native provider histories such as
`~/.copilot/session-state`. Use new test conversations and never drive the same
native session concurrently from two instances. Avoid changing shared MCP or
provider settings while testing.

## 4. Verify readiness in layers

First check HTTP and the Vite API proxy:

```powershell
Invoke-WebRequest http://127.0.0.1:3012/api/auth/status -UseBasicParsing -TimeoutSec 5
Invoke-WebRequest http://127.0.0.1:5202/ -UseBasicParsing -TimeoutSec 5
Invoke-WebRequest http://127.0.0.1:5202/api/auth/status -UseBasicParsing -TimeoutSec 5
```

HTTP 200 proves those routes are reachable, **not** that Copilot can create a
session. The authenticated `/api/copilot/models` route additionally exercises
the app's SDK client and model discovery.

Run this independent SDK smoke check from the worktree root. It uses the SDK's
bundled runtime, checks authentication, and creates an empty session in a
temporary config directory. It does not send a prompt or request a model run:

```powershell
$env:COPILOT_CLI_PATH = $null
@'
import { CopilotClient, approveAll } from '@github/copilot-sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const scratch = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-sdk-smoke-'));
const gitHubToken = process.env.COPILOT_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
const client = new CopilotClient(gitHubToken ? { gitHubToken } : {});
let session;
try {
  await client.start();
  const status = await client.getStatus();
  const auth = await client.getAuthStatus();
  if (!auth.isAuthenticated) throw new Error('Copilot runtime is not authenticated');
  session = await client.createSession({
    configDirectory: scratch, workingDirectory: scratch,
    enableConfigDiscovery: false, availableTools: [], onPermissionRequest: approveAll,
  });
  console.log(JSON.stringify({
    version: status.version, protocolVersion: status.protocolVersion,
    authenticated: auth.isAuthenticated, sessionCreated: Boolean(session.sessionId),
    promptSent: false,
  }));
} finally {
  try { await session?.disconnect(); }
  finally {
    try { await client.stop(); }
    finally { await rm(scratch, { recursive: true, force: true }); }
  }
}
'@ | node --input-type=module
if ($LASTEXITCODE -ne 0) { throw 'Copilot runtime smoke failed' }
```

An empty session may not have a persisted native file. Do not call
`deleteSession` blindly after disconnecting it; remove the dedicated temporary
config directory instead.

If startup reports **SDK protocol version mismatch**, check the installed SDK
and the executable selected by `COPILOT_CLI_PATH`. Agent terminals can inherit a
standalone CLI override. Clear an unintended override before spawning the app
so the SDK uses its bundled compatible runtime. Do not upgrade packages or
force an incompatible CLI without evidence.

## 5. Real UI acceptance

### Session titles (no model request required)

In the isolated preview database, use fixture transcripts outside native provider
history directories. Seed a session with only its initialization event and populate
its file-metadata cache. Confirm that it initially appears as `New Session`, then
append a visible user message without clearing the cache.

Cloned accounts retain project-exclusion patterns: ensure the fixture project is
not excluded, and adjust settings only in the isolated database if needed. Desktop
and mobile session-title elements can coexist in the DOM; browser assertions must
select visible text rather than the first matching element.

Check `/api/sessions/recent`, `/api/projects`, and the Claude project-session
pagination route. The next list read must derive the title from the conversation
instead of retaining the initialization-only cache. Confirm the same title in both
Recent and Projects views after a page reload.

Also verify that manual names and provider-generated titles remain unchanged,
assistant-only conversations receive a fallback title, Codex internal context is
not used as a title, and truly empty conversations retain the placeholder.
Missing titles are repaired on selected list reads, not by indexing every
transcript or rewriting native history. Regression coverage lives in
`server/session-titles.test.js`.

### Favorite conversation groups (no model request required)

Use the isolated-database wrapper above with:

```powershell
node node_modules\vitest\vitest.mjs run server\favorites.test.js `
    src\components\sidebar\view\subcomponents\__tests__\FavoriteGroups.test.tsx --maxWorkers=2
```

In the preview, create two groups from Favorites. Use the star beside a conversation
in Recent, Projects, or conversation-search results to choose its group. A
conversation can belong to only one group, including archived groups: remove it
before adding it elsewhere. Adding a child does not add its ancestors. When both
parent and child are members, their original fork relationship is displayed.

Verify removing a parent keeps the child in the group as a root, without changing
the source conversation or its fork metadata. Re-add the parent and confirm the
nesting returns. Archive the group and expand Archive: the hierarchy must be
Archive -> group -> conversations. Restore the group and verify membership and
nesting survive. Reload the page and repeat the checks. Archived membership can
still be removed; adding members requires restoring the group first.

Groups are scoped to the authenticated user and stored in `favorite_groups`.
Memberships live in `favorite_group_sessions`, with a database uniqueness
constraint on `(user_id, session_id, provider)`. Group archive does not set the
source session's `isArchived` flag. No transcript rewrite or full-history index
is involved.
Copilot's native-to-managed ID reconciliation transfers favorite memberships in
the same transaction before removing the native alias. If both identities were
already saved, the existing managed identity's group takes precedence.
Favorite tree hydration also resolves stored native fork IDs to their managed
member IDs without rewriting the original fork metadata.

Authenticated routes: `GET/POST /api/favorites`, `PATCH /api/favorites/:groupId`
with `{ archived: boolean }`, `POST /api/favorites/:groupId/sessions` with
`{ sessionId, provider }`, and
`DELETE /api/favorites/:groupId/sessions/:sessionId?provider=...`.
Invalid input returns 400, an inaccessible group or missing session returns 404,
and conflicting membership or adding to an archived group returns 409.

### Copilot turn lifecycle (real model request)

With permission to make real model requests, sign in at the preview URL, select
Copilot and an available model, then use a new conversation in a safe test
project. Capture normalized event kinds, session IDs, busy state and timing;
avoid dumping prompts, tool payloads, tokens or unrelated history.

| Case | Expected outcome |
| --- | --- |
| Send, finish, then send again | The same live session is reused; the next turn is accepted after terminal completion. |
| Stop during a running turn | UI remains busy with stopping status until SDK abort acknowledgement and busy-state release; only then does it unlock. |
| Send after cancellation | The next turn succeeds without recreating the cached connection. |
| Overlapping send | Only the extra send is rejected with `isProcessing: true`; no terminal completion or failure notification is emitted for the owner. |
| Reconnect while stopping | The reconnecting writer receives final acknowledgement once, after cleanup. |
| Root versus subagent terminal events | Subagent idle/error/shutdown does not finish the root turn; root shutdown releases it with an error. |
| Background conversation receives a busy rejection | Its processing state is preserved without locking an unrelated viewed conversation. |

Cancellation completion uses `exitCode: 130`, `aborted: true`, `success: true`.
Normal completion follows root `session.idle`. A local abort request or the
resolution of `session.send()` alone is not proof that the turn is finished.
The SDK regressions cover terminal-event and duplicate-send races without
requiring nondeterministic live model behavior.

`playwright.config.js` defaults to `http://localhost:5173` and does not start a
server. Check each selected browser spec for hardcoded origins and account
setup before running it; do not assume it targets the preview on `5202`.

## 6. Handoff and cleanup

Report the exact checkout, URLs, checks performed, model requests made, known
failures, and services still running. Distinguish implemented/tested/committed/
merged/pushed/running. A local merge does not update an already-running backend.

Keep a user-requested preview running until they are done. Do not remove its
worktree or database while it is in use. Stop bounded test sessions when their
checks finish; later stop only the preview's verified processes/tmux session and
remove only its dedicated scratch files. Never kill processes by name or clean
unrelated worktrees.
