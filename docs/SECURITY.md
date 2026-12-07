# Security

What LocalAI protects, how, and where it does not. Everything here is what the code does today
(file references are to this repository); planned work is listed only under [Known gaps](#known-gaps).

## Threat model

- **Trusted:** the owner, the Windows host's logged-on user, the Mac running Claude Code, and anyone who can
  push to `main` on GitHub (the host deploys whatever is there).
- **Semi-trusted:** any device on the home LAN. It can use the app. It must not be able to run code on the
  Windows host, read host secrets, or impersonate the Mac.
- **Untrusted:** the internet, and other websites open in a LAN browser.
- **Treated as compromisable:** the appliance container itself. It runs developer commands for anyone on
  the LAN, so host-side execution must not depend on trusting it.

## Network exposure

| Surface | Reachable from | Control |
|---|---|---|
| App and API, port 3080 (plain HTTP) | Windows host only | Published on `127.0.0.1` (`deploy/stack/compose.yml`); host scripts use it. Other devices come through HTTPS |
| HTTPS, ports 80/443 (Caddy) | LAN, private network profile only | Firewall rule `Local AI HTTPS` (`deploy/Install-LocalAI-HTTPS.ps1`). No sign-in (see gaps); cross-site browser writes blocked ([guard](#other-controls)) |
| PowerShell Workbench, port 3090 | Windows host only | Published on `127.0.0.1` only (`deploy/Enable-LocalAI-HostOnlyPort.ps1`) |
| GridCraft bridge, ComfyUI | Windows host only | Bound to `127.0.0.1` by this repo's installers (`Install-GridCraft-Bridge.ps1`, `Install-ComfyUI-Task.ps1` `-Listen` default) |
| Ollama, n8n | Windows host only, **if configured so** | Expected host configuration, not enforced by this repo: Ollama via the user env var `OLLAMA_HOST=127.0.0.1:11434`, n8n via `-p 127.0.0.1:5678:5678` on a container defined outside the repo. Verify below |
| Mac | nothing | The chat bridge and hooks only make outbound calls |

Nothing should be port-forwarded from the router.

Verify the loopback bindings on the host (every `LocalAddress` should be `127.0.0.1`, and n8n's port
mapping should read `127.0.0.1:5678->5678/tcp`):

```powershell
Get-NetTCPConnection -State Listen | ? LocalPort -in 11434,5678,8188,8787 | Select LocalAddress, LocalPort, OwningProcess
docker ps --format '{{.Names}} {{.Ports}}'
```

## PowerShell Workbench

Running PowerShell on the host is the most powerful thing the system does, so it has the most layers
(`app/server.js` `localUiRequest`/`requireLocalUi`; `host/powershell-bridge/`):

1. **Host-only port.** With `LOCAL_UI_PORT` set, Workbench APIs answer only on requests that arrived on that
   socket port, which Docker publishes on the host's `127.0.0.1`. A LAN client cannot reach it, even by faking
   the Host header.
2. **Loopback Host header.** The Host header must be `localhost`, `127.0.0.1` or `::1`, which blocks
   DNS-rebinding pages in the host's own browser.
3. **UI token.** Every Workbench call needs `X-LocalAI-PowerShell-Token` matching `POWERSHELL_UI_TOKEN`
   (`C:\LocalAI\powershell-bridge\ui-token.txt`).
4. **Approval, then an explicit `RUN`.** A job is created, approved, then queued with the typed confirmation `RUN`.
5. **Signed jobs.** The browser signs `localai-ps-v1\n<id>\n<cwd>\n<timeoutSec>\n<script>` with HMAC-SHA256
   using `approval-key.txt`. The host runner verifies the signature (constant-time compare) before running.
   The key exists only on the host and in the operator's browser session, never in the container, so a
   compromised container cannot produce a runnable job.
6. **Runner limits.** The runner authenticates to the appliance with a bearer token (`host-token.txt` /
   `POWERSHELL_BRIDGE_TOKEN`), accepts working directories only under `C:\Projects`, `C:\repos` or `C:\LocalAI`
   (checked on both sides), and runs as the logged-on user at limited privilege.

The runner's scheduled task (`Local AI PowerShell Host`) can be removed with
`Enable-LocalAI-PowerShellHost.ps1 -Disable`; without it, approved jobs simply wait.

## Claude chat relay

Details in [Claude chat › Security notes](CLAUDE-CHAT.md#security-notes). In short (`app/claude-chat.js`):

- The Mac authenticates with a 32-byte key; the appliance stores only its SHA-256 in
  `/data/claude-chat-mac-key.sha256`, written by `host/claude-chat/install.sh` over ssh. No endpoint can set it.
- Phones and browsers pair with a 6-character code (10 minutes, at most 5 pending) that only the Mac can
  approve. The device cookie `localai_chat_device` is HttpOnly, `SameSite=Lax` (a link from a notification still
  carries it; mutating routes have the cross-site guard), path `/` (it is the sign-in for all of Local AI, see
  [Sign-in](#sign-in-report-only-dangerous-routes-refused)), valid 180 days and renewed on each app load, and `Secure` when the device paired over HTTPS (a TLS socket or
  `X-Forwarded-Proto: https` from Caddy; `requestIsHttps`); the appliance stores only its hash. Any paired device can
  revoke any device. The header is trusted from any client: spoofing it on the host's port 3080 only makes that client's own
  cookie HTTPS-only.
- The Mac side (bridge, hooks, CLI) talks to `https://10.0.0.81` and verifies it against the LocalAI CA, which
  `install.sh` fetches over `ssh windows` (authenticated), checks with `openssl x509` and records in
  `~/.claude/localai-chat/config.json`. Verification is never turned off; an untrusted certificate fails with a log
  line. If HTTPS is not available at install time, the installer keeps plain HTTP and says so (see gaps).
- POSTs to the relay reject a foreign `Origin` and require `Content-Type: application/json` (`checkPost`).
- Web messages act with the Claude Code session's own permissions and cannot answer permission prompts.

## Other controls

- **The appliance runs as `node` (uid 1000), not root** (`user: "1000:1000"` in `deploy/stack/compose.yml`, since
  19 Oct 2026). It can write its data volume (a one-shot `appliance-data-owner` job hands `/data` to it on each
  `compose up`) and the workspace folders, and nothing else in the container. Host scripts that run the appliance image
  on its data (deploy maintenance in `Storage-LocalAI.ps1`, `Restore-LocalAI-Data.ps1`) use the same user, so the files
  SQLite creates stay writable by the appliance. `Test-LocalAI-Stack.ps1` reports a container running as another user.
- **Cross-site request guard.** Before routing, every `POST`, `PUT`, `PATCH` and `DELETE` is rejected with 403
  `Cross-site request blocked` when `Sec-Fetch-Site` is `cross-site`, or when an `Origin` header is present and its
  host:port matches neither the `Host` header nor `X-Forwarded-Host` (`crossSiteRequest` in `app/server.js`;
  `tests/cross-site-guard.test.cjs`). So another website open in a LAN browser can no longer drive the API, whatever
  the content type. Requests that carry neither header (curl, scripts, hooks, the host's jobs) pass: this blocks
  browsers being used against the appliance, it does not authenticate anyone. `GET` is not checked, so `GET` routes
  must stay free of side effects.
- **Host name guard (DNS rebinding).** Before anything else, a request whose `Host` is a name the appliance doesn't
  answer to gets 421 (`hostAllowed` in `app/server/http.js`; `tests/host-allowlist.test.cjs`). A page that re-points
  its own name at this machine looks same-origin to the browser, so the Origin checks can't catch it, but its `Host`
  is still its own name. Allowed: IP addresses, names without a dot (`localhost`, `local-ai-appliance`, the PC's name),
  names under suffixes no one can register publicly (`.localhost`, `.local`, `.home.arpa`, `.test`, `.invalid`,
  `.internal`, `.lan`), and the configured `LOCALAI_NAME`, `LOCALAI_HOST_IP`, `LOCALAI_REMOTE_NAME` (the Tailscale
  name) and `LOCALAI_ALLOWED_HOSTS`. Caddy keeps the browser's `Host` when it proxies, so its sites pass.
- **Board text is untrusted.** Until sign-in (#331) ships, anyone who can open Local AI can type a backlog item or a
  Hand to Claude request. `POST /api/improve/handoff` has the same-origin and JSON checks, and the typed text is kept
  in the item's `request` and quoted in its `fix` between `<<<UNTRUSTED_REQUEST` and `UNTRUSTED_REQUEST>>>` (any
  `<<<`/`>>>` inside it defused), never spliced into the instruction (`handoffItem` in `app/improve.js`).
- **Child process environment.** A command the app spawns (`node`, `npm`, `npx`, `git`, `python3`, `pytest`) gets only
  the system variables on an allow-list: `PATH`, `HOME`, the user, shell and host names, `LANG`/`LANGUAGE`/`LC_*`, `TZ`,
  `TERM`, the temp folders, `NODE_ENV`/`NODE_OPTIONS`/`NODE_PATH`/`NODE_EXTRA_CA_CERTS` and Windows' equivalents
  (`CHILD_ENV`). The staged copy of the server that a self-change's smoke test starts also gets the appliance's own
  settings that aren't secrets, each by name (`SERVER_ENV`: ports, folders, service addresses, timeouts, switches).
  Second check on both: no variable whose name matches `TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL`, so the printer
  keys (`LOCALAI_BAMBUDDY_CONTROL_KEY`, `LOCALAI_BAMBUDDY_STATUS_KEY`), `LOCALAI_MATERIALS_KEY` and
  `LOCALAI_HUB_KEY_SHA256` never reach a child. A new setting is added to `SERVER_ENV`; a new secret gets a name the
  pattern matches; the test fails on a variable the server reads that is neither (`childEnv` in
  `app/server/workbench.js`; `tests/security-contract.test.cjs`).
- **Cloud models.** Off until the owner switches them on (`PUT /api/models/routing`, a guarded write). Then only work the
  coordinator classes as not private goes to Groq or Cerebras (`app/model-router.js`: House questions, voice, files,
  photos and health/money/identity words always stay local), with this PC's model as the last resort. The keys
  (`LOCALAI_GROQ_API_KEY`, `LOCALAI_CEREBRAS_API_KEY`) come from `stack.env`, are filtered from child processes by the
  rule above, and are scrubbed from every error and status (`app/cloud-models.js`; `tests/cloud-models.test.cjs`).
- **File access.** Files and Repository paths are resolved inside `WORKSPACE_ROOT` (`safeWorkspacePath`); writes
  and commands need `approved: true` in the request body. That flag is a confirmation step, not authentication.
  Commands are limited to `node`, `npm`, `npx`, `git`, `python3` and `pytest`, run without a shell, with a
  two-minute timeout.
- **Model management.** Pull, cancel and delete check `Origin` and `Content-Type`; the default model and
  the GridCraft model (plus `PROTECTED_MODELS`) cannot be deleted.
- **GridCraft bridge.** Bound to `127.0.0.1`; CORS limited to the configured LocalAI origins; one run at a time.
- **Workshop display.** The appliance sends the display only `GET` requests: `/hardware/health` (a `401` there
  means its sign-in is on); when `LOCALAI_WORKSHOP_STATUS_TOKEN` is set, `/api/status/lite` with that read-only
  Bearer token; and when `LOCALAI_WORKSHOP_CODE_TOKEN` is set, `/api/portal-code` (below) (`LOCALAI_WORKSHOP_URL`, private addresses and `.local` names only). Both answers are rebuilt field by
  field. The token opens only that status route on the display; it lives in `stack.env`, is never sent to the browser,
  logged, stored or put in an error, and child processes don't get it. The display's portal and printer controls are
  linked to, never proxied, so Local AI never becomes a way to the printer controls
  ([Workshop display › Printer status](WORKSHOP-DISPLAY.md#printer-status-read-only-token)). Note: the display's current firmware has no sign-in at all
  (see [Workshop display › Current state](WORKSHOP-DISPLAY.md#current-state-18-oct-2026-the-portal-has-no-sign-in)); a fix is being prepared in that repo
  ([Workshop display](WORKSHOP-DISPLAY.md#why-the-portal-isnt-proxied)).
- **Workshop display sign-in code (a deliberate trade-off).** With `LOCALAI_WORKSHOP_CODE_TOKEN` set, Services ›
  Workshop display › **Show sign-in code** reads the display portal's current sign-in code
  (`POST /api/workshop/portal-code`) and shows it. Local AI has no sign-in of its own (see gaps), so **anyone who can
  use Local AI can read the portal code**, and with it sign in to the portal and use the printer controls. For this
  single-owner home setup that is accepted: the gate is who can reach Local AI at all (the home network and the
  owner's own Tailscale devices), the same gate that already stands in front of everything else here. If Local AI ever
  has other users, remove the key. What limits the exposure: the route is POST with the cross-site guard and the JSON
  check, so another website or a prefetch can't read it; the code is never logged, stored, cached (`no-store`) or put in
  a `GET` answer; each read adds an Activity entry ("Workshop sign-in code shown", without the code); the browser keeps it
  on screen for at most 60 s and never in storage or the URL; the key opens only that one route on the display and can
  be revoked there at once ([Workshop display › Sign-in code](WORKSHOP-DISPLAY.md#sign-in-code-on-the-services-card)).
- **No secrets in the image or repo.** `.gitignore` excludes keys and `.env`; CI and the candidate test
  fail on `.env`, `.key`, `.pem`, `.pfx` or `.p12` files under `app/`. Tokens reach the container only as
  environment variables; `Enable-LocalAI-HostOnlyPort.ps1` passes them through a user-only temp file that it deletes.
- **Deploys** are pulled: the host fetches `origin/release` every five minutes and runs whatever is there,
  including that commit's own candidate tests and deploy scripts. Nothing on the LAN can push code to the
  appliance, but anyone who can push to `release` can run code on the host (see gaps).
- **HTTPS.** Shipped: Caddy (`local-ai-https`) terminates TLS on 443 with its own local CA
  (`deploy/caddy/Caddyfile`, `deploy/Install-LocalAI-HTTPS.ps1`), redirects port 80 to HTTPS, and serves the CA
  certificate at `http://<host>/localai-ca.crt`. Each device trusts the CA once; **Health › Secure connection**
  tells a device whether it is on HTTPS and whether it already trusts the CA. Setup: [Deploy › HTTPS](DEPLOY.md#https-with-caddy).

## Sign-in (report only, dangerous routes refused)

Every API request is checked for a paired device's cookie or the Mac key, except the host's own: no `X-Forwarded-For`,
from loopback or the Docker network's gateway (the Windows host's requests arrive through the published port from the
gateway; `LOCALAI_HOST_ADDRESSES` overrides it). Other containers on the network (n8n, SearXNG, the Ollama proxy) are
checked like any caller, so a workflow can't use the guarded routes unsigned (`app/signin.js`; design: `docs/superpowers/specs/2026-10-18-sign-in-design.md`). A request without either
is counted by caller (IP address, device type, last route), and **Settings › Sign-in** lists them.

Most routes are still only reported. The routes that run code, write or list the workspace, fetch arbitrary URLs from
the container, stage or approve changes, decide approvals, or post and clear alerts are **refused** with
`401 {"error":"Sign in on this device first…","signIn":true}`: `/api/workbench/*`, `/api/computer/*`,
`/api/browser/fetch`, `/api/actions/http-check`, `/api/repo/inspect`, `/api/changes*`, `/api/approvals/create|decide`,
`/api/display/approvals/decide` and `/api/display/lab/verdict` (the display's key still signs them in), `/api/display/notify`, `/api/engineering/*`,
`/api/issues/prepare-change`, `/api/improve/handoff|item|idea|signal` and `/api/claude/findings/decision|vote` and `/api/claude/findings|events` (each changes Claude's queue; the Mac's hooks and Claude sessions send the Mac key), `/api/claude/board|priorities` and `/api/improve/items` (reading that queue: session titles and folders, handed-over requests, the owner's notes), `/api/powershell/*`, `/api/notifications/system|seed|update` and
`/api/signin/report/clear`, `/api/workshop/portal-code` (it hands out the display's sign-in code), and `/api/facts/suggestions` and `/api/facts/suggestions/decide` (suggested facts quote what was said in a chat, and Save writes a fact; reads are refused too), and `/api/journal` and `/api/journal/delete|ask` (the owner's past work: reads are refused too), and `/api/research/*` (research intake: reads are refused too) (`GUARDED` in `app/signin.js`); and, for any method but GET, starting agent runs
(`/api/agents/dispatch|run|missions/start|specialist/run`), retrying, cancelling, updating or rating runs (`/api/runs/feedback`), GridCraft workbook writes, `/api/knowledge/import|delete`, `/api/conversations/delete`, memory changes, model pulls and deletes,
`/api/library/delete`, `/api/items/delete` and `/api/display/alerts` (`GUARDED_WRITES`). Pair a browser under
Improve › Claude Code to use them.
`LOCALAI_SIGN_IN=required` in `stack.env` refuses every API route that isn't open.

Requests that did not come through Caddy (the host's own port 3080, the Docker network) and the routes a device needs
before it is paired (`/healthz`, `pair-request`, `pair-status`, `whoami`) are not checked; pages and static files never
are.

## Research intake

Research intake reads the feeds (Atom and RSS) the owner registers and stores their entries as data
(`app/research/`; design: `docs/superpowers/specs/2026-11-19-knowledge-loop-design.md`).

- **Off by default.** It runs only with `LOCALAI_RESEARCH=on` in `stack.env`. The **Pause** control
  (`POST /api/research/pause {"paused":true}`) stops it too. Off or paused means no network calls at all: no tick
  fetches and a manual fetch is refused (409). A fetch already in flight when Pause is pressed finishes (20 s at most);
  nothing new starts. To stop it, pause it, or unset `LOCALAI_RESEARCH` and restart.
  With the switch off the three reads answer 200 with `enabled:false` and empty lists, and the four writes answer 409
  `{"error":"research is off"}`. A store that cannot be read is an error status, never an empty list.
- **Fetch rules** (`app/research/net-guard.js`, `fetcher.js`): https and port 443 only; only the source's own host
  (exact match); IP-literal hosts are refused; every address the host resolves to is checked and the connection is
  pinned to a checked address; each redirect is checked again (3 at most); 2 MiB at most; 20 s for the whole call;
  only the feed media types (`application/atom+xml`, `application/rss+xml`, `application/xml`, `text/xml`); compressed
  responses are refused (`Accept-Encoding: identity`); no credentials in the URL, no cookies, no authorization header;
  the user agent is `LocalAI-feed-reader/1`.
- **Two more fetch kinds, same rules** (pi-hub amendment A42 D1 and D3). The caller names the kind and the kind changes
  only the media types accepted: `page` (the page a feed entry links to) takes `text/html` only; `robots` (a host's
  `robots.txt`) takes `text/plain`; a feed fetch still refuses both. An unknown kind is refused before any lookup.
  `app/research/robots.js` answers `rules`, `none` (a 404: allowed) or `unreadable` (any other failure, a timeout, or a
  body that is not robots.txt text: not allowed); asked about anything that is not a parsed rules object it answers
  "not allowed". A caller may pass `checkHop`, which the fetcher asks about every redirect target after the guard and
  before the request; only `true` lets the hop go ahead. `app/research/page-text.js` turns a page into plain text with
  no I/O; scripts, styles and page furniture go with their content. Intake does not fetch pages yet: only
  `scripts/research-page-dry-run.mjs` (A42 D7, run by hand, stores nothing) uses these. It requests a feed, its host's
  `robots.txt` and the links of that feed's short entries on the same host that `robots.txt` allows; a redirect from
  one of those is followed only to a same-host path `robots.txt` also allows (otherwise the target is not requested),
  and a link found inside a page is never requested.
- **Addresses refused.** IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`,
  `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`. IPv6 is allowed only
  inside `2000::/3`; the forms that carry an IPv4 address (mapped, NAT64, 6to4) are judged by the IPv4 list; the
  IPv4-compatible, Teredo, documentation, discard, site-local, unique-local, link-local and multicast ranges are refused.
- **Caps.** 3 sources per tick (every 30 s), 200 fetches per day, a schedule of 60 to 10,080 minutes per source,
  quarantine after 5 consecutive failures (a quarantined source is never resumed automatically; the owner sets it
  active again), and the newest 2,000 stored document revisions per source are kept, and the newest 50 fetch rows per
  source plus every row from today. If a fetch cannot be recorded, intake stops for 15 minutes and says so in
  `GET /api/research/state` (`error`).
- **Feed text is untrusted plain text.** Tags are stripped from the title and text only, as defence in depth. The
  guarantee is at render: every document field (id and `ref`, url, title, text, published) is untrusted, and anything
  that shows one must use `textContent` or the kit's escape helper, never `innerHTML`. It reaches no model in this
  release.
- Secrets are redacted (the journal's `redact`) in the title, the text and the failure reasons. The entry URL, the entry
  id and the etag are stored as received. A commit hash or other 40+ hex string in feed text is redacted by the same
  rule the journal uses. An entry id longer than 512 characters is stored as a hash (`sha256:` and its hex digest).
- Every `/api/research/*` route is in `GUARDED` (`app/signin.js`): a caller without a paired device or the Mac key is
  refused, reads included, because the source list and what was read show what the owner follows.
- **Model budgets** (`app/research/budget.js`, amendment A32 D2). Research code that calls a model reserves its budget first:
  per topic (`budget_daily_model_calls`, `budget_daily_characters`), per repository (10 calls a day by default), per day
  (20 calls, 100,000 characters) and per week (100 calls, 500,000 characters); Tier 2 (cloud) is zero until the owner sets
  `budget.tier2.day.*` in `research_meta`. Spend is an append-only `research_events` row. An exhausted cap queues nothing and
  loses nothing: the call is refused with the cap, its limit and when it resets, and intake keeps running. A cap or counter
  that cannot be read refuses the call and shows `unreadable` on `GET /api/research/state`, never zero used.
- **The reader** (`app/research/reader-job.js`, A31 phase 2, A32 D4) is off unless **both** `LOCALAI_RESEARCH=on` and
  `LOCALAI_RESEARCH_READER=on`. Every 30 s it reads at most one new or revised stored document with the local model and no
  tools (never the network), only if an active topic matches the document's source, the budget allows it and nothing
  interactive is using the model. The document sits in an untrusted block; a finding is kept only if its quote appears
  word for word in the document; at most 10 new findings a day. A refusal leaves the document queued; three model failures
  skip one document and say so. `GET /api/research/state` shows the reader's last outcome, cursor and counts.
- **Measures** (`app/research/measures.js`, design 11.8) are computed from stored rows on `GET /api/research/state`: cost per
  validated improvement, model calls avoided, recommendation precision, investigation efficiency. A zero denominator is
  `noData`, not 0%; a failed read of any input makes the whole block `unreadable`. Nothing a model says feeds them.
- **Recorded outcomes** (`app/research/outcomes.js`, design 11.8) are the inputs of defect detection and regression
  escapes: `POST /api/research/ship-outcome` (a change `shipped`, later `reverted` or `fixed_after_ship`, with the owner's
  word on whether a gate should have caught it) and `POST /api/research/defects` (a seeded or confirmed defect and whether
  a Tier 0 or Tier 1 check flagged it). Both sit under the guarded `/api/research/*` prefix (paired device or Mac key) and
  answer 409 while research is off. The route fixes the writer to `owner`; deterministic code may write as `code`. No
  model, reader or agent tool is given the recorder. Rows are append-only `research_events` (no schema change); free text is
  redacted and capped. They change no permission, budget, safety rule or trusted instruction file. A zero denominator is
  `noData`; a row that cannot be parsed makes the measures `unreadable`, never zero.

## Known gaps

| Gap | Effect | Where |
|---|---|---|
| GitHub access to this repo means code on the host | The auto-deploy runs `origin/release` and that commit's scripts as the host user. Only `npm run ship` moves `release`, after local CI passed on that exact tree, so a mistaken push to `main` doesn't deploy; but anyone with push access can still move `release` themselves (GitHub branch protection needs a paid plan on a private repo). Protect the GitHub account | `deploy/Run-LocalAI-AutoDeploy.ps1`, `scripts/local-ci.mjs` |
| Ollama and n8n loopback binding is host configuration | If `OLLAMA_HOST` is unset or n8n is published on all interfaces, the model API or the n8n editor is open to the LAN without auth | [Network exposure](#network-exposure) |
| Most API routes are report-only | Without a paired device, anyone on the LAN or tailnet can still read conversations and projects and start runs. Code execution, workspace writes, changes and approvals are refused ([Sign-in](#sign-in-report-only-dangerous-routes-refused)); `LOCALAI_SIGN_IN=required` closes the rest | `app/signin.js` |
| Change requests run model-written patches | Only a paired device, the Mac key or the host can request one (`/api/changes*` is guarded). A `self` change copies `SELF_APP_ROOT` to `DATA_DIR/change-staging/<id>/app`, applies a model-written patch there and validates it by running `node --check` and starting the staged `server.js` inside the container. Shipping it only hands it to a Claude session as an Improve item; it reaches the live app only as a pull request the owner merges. A `workspace` change, once approved, writes its files into `WORKSPACE_ROOT` | `stageChangeByIdUnlocked`, `validateStagedChange`, `apiChangeRequestApply` in `app/server.js` |
| Chat device cookies paired over plain HTTP lack `Secure` | A device that paired on `http://<host>:3080` (or before this change) keeps a cookie its browser also sends over plain HTTP. Re-pair it on the HTTPS address to get a `Secure` cookie | `app/claude-chat.js` |
| Claude board endpoints are unauthenticated | Any LAN client can post events and findings, vote, and change finding status | `/api/claude/*` in `app/server.js` |
| Nightly backups go to OneDrive | A copy of the whole database leaves the PC | `deploy/Backup-LocalAI-Data.ps1` (`-OffsiteRoot`) |
| Volume backups hold secrets in plain archives | `C:\LocalAI\backups\volumes` contains Caddy's root key and n8n's credentials with their key; it stays on this PC's disk, and the script refuses a cloud-synced copy location (OneDrive, Dropbox, iCloud, Google Drive) | `deploy/Backup-LocalAI-Data.ps1` (`-VolumeRoot`, `-VolumeCopyRoot`) |
| `/go/n8n` and `/go/comfy` redirect to ports bound to loopback | They only work on the host itself | `redirectFor` in `app/server.js` |
