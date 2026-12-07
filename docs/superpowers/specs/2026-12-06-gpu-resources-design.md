# GPU resources: seeing and coordinating the shared GPU

Status: phases 1 and 2 approved by the owner to build and ship (6 Dec 2026); phases 3 to 5 are direction only, each
needing its own approval before any code. Order of work: correct lifecycle and telemetry first, scheduling later. Nothing in this document changes who may use the GPU or when a model is unloaded.

## Why

The Windows PC has one 6 GB GPU. Ollama (text) and ComfyUI (images) both use it, and so do clients Local AI does not
control (the Mac, the command line, the responses proxy, GridCraft's host agent). On 6 Dec 2026 an image request was
refused for 30 minutes after every chat: chat asked Ollama to keep its model for 30 minutes, and with
`LOCALAI_GPU_EXCLUSIVE=off` Local AI never unloads a model it cannot prove is its own. #677 let the host shorten that
time (the appliance now runs `LOCALAI_KEEP_ALIVE=2m`). That fixed a setting. It did not give the owner any way to see
what holds the GPU, why a request was refused, or when to try again.

## What exists (and stays)

There is one coordinator already; this design extends it and adds no second one.

| Piece | Where | Owns |
|---|---|---|
| Usage tracker | `createModelUsageTracker`, `app/text-context.js` | Which models Local AI is running now (counts), the single image reservation and who waits behind it. In memory. |
| Mission queue | `createModelQueue`, `app/agent-runtime.js` | One mission or specialist turn at a time. In memory. |
| Image admission | `checkExternalGpuBusy`, `app/server.js`; `app/server/images.js` | Refuses an image while text work runs, ComfyUI has other work, or (shared mode) any model is resident. |
| Honest external state | `summarizeExternal`, `app/busy.js`, served at `GET /api/busy?external=1` | Tells apart Local AI's own work, someone else's, "loaded, activity unknown" and "could not read". |
| Loaded-model detail | `loadedList`, `app/model-runtime.js` | Size, VRAM share and `expiresAt` for each resident model. |

Safety rules that hold through every phase:

1. A resident model is not an idle model. Ollama's `/api/ps` cannot show whether another client is mid-request.
2. Shared mode never unloads a model, never interrupts ComfyUI, and refuses when ownership is uncertain.
3. A read that failed is "unknown", never "empty", "idle" or "free".
4. `LOCALAI_GPU_EXCLUSIVE` stays an operator's statement about the host, off by default. No phase turns it on.

## Findings from the code (6 Dec 2026, at `4f67b239`)

| # | Finding | Where | Phase |
|---|---|---|---|
| 1 | Tracker state, the image reservation, the keep-alive time and exclusive mode are exposed by no route. | `app/text-context.js:139-155`, `app/server.js:19` | 1 |
| 2 | A failed Ollama read is shown as nothing loaded: `/api/busy?external=1` returns `residentModels: []`; `/api/models` returns `loadedCount: 0`; a malformed `/api/ps` reads as empty. Each occurrence is classed as presentation or admission; one that lets admission pass is a release blocker. | `app/busy.js:54-61`, `app/model-runtime.js:103-106,213-219` | 1 |
| 3 | The browser helper drops the refusal's `code` and `runId`, so no screen can say why an image was refused or when to retry. `expiresAt` is never shown to the owner. | `app/public/app.js:15,488` | 2 |
| 4 | In shared mode an image that times out is left running in ComfyUI while the reservation is released; the next request reports it as someone else's job. | `app/server/images.js:116-119` | 1 |
| 5 | Images are refused at once while text runs; text waits behind an image, up to 180 s for chat against image jobs of 7 to 60 minutes. | `app/server/chat.js:283`, `images.js:216-224,296` | 3 |
| 6 | All coordination state is lost on restart; a ComfyUI job submitted before it comes back as "external". | section "What exists" | 1 |
| 7 | Background jobs (owner-fact suggestions, the research reader) and the deploy hold use the plain busy check, which cannot see ComfyUI or other Ollama clients. | `app/fact-suggestions.js:207`, `app/research/reader-job.js:82` | 3 |
| 8 | Agent World's Foundry shows "Working" whenever a model is merely loaded. | `app/public/street/foundry.js:21-23` | 2 |
| 9 | No OS-level GPU or VRAM number is read. ComfyUI's `/system_stats` carries device VRAM but is probed only for its status code. | `app/server/status.js:103` | 1 (ComfyUI's figure only) |

## States

One vocabulary, used by the route and the screen. It is `summarizeExternal`'s, with the image side added.

| State | Meaning | Evidence |
|---|---|---|
| idle | Nothing loaded, nothing queued. An observation, not a promise: another client can start at any moment. | `/api/ps` empty, ComfyUI queue empty, tracker empty |
| text active | Local AI is running a text request. | tracker count above 0 |
| text resident | A model is loaded and Local AI is not using it. Whether someone else is cannot be known. | `/api/ps` lists a model the tracker does not hold |
| image active | Local AI holds the image reservation. | tracker reservation, `isImageActive()` |
| external image | ComfyUI is working and it is not Local AI's job. | ComfyUI queue above 0 without a reservation |
| unknown | A source did not answer or answered nonsense. | per-source `state: failed` |

"Transition" (a model unloading, a checkpoint loading) is not a state Local AI can observe; the screen does not invent it.

## Phase 1: read-only observability (approved)

One new route, `GET /api/gpu`, owner-only like `/api/busy`. It reads; it decides nothing and changes nothing. It must not
call `checkExternalGpuBusy` (that is the admission decision) or any unload, warm or interrupt function, and a test
asserts that only GET requests leave it.

Shape, following `/api/contract/models` (`app/server/contract.js`): every source carries its own state and time.

```json
{
  "as_of": "2026-12-06T23:14:40.637Z",
  "state": "text_resident",
  "sources": {
    "ollama": { "state": "ok", "checked_at": "…", "error": null },
    "comfy":  { "state": "ok", "checked_at": "…", "error": null }
  },
  "policy": { "exclusive": false, "keepAlive": "2m" },
  "text": {
    "active": [],
    "resident": [ { "name": "qwen3:4b-instruct-32k", "sizeVramBytes": 0, "gpuOffloadPct": 100, "expiresAt": "…", "heldByLocalAI": false } ]
  },
  "image": { "reserved": false, "waiters": 0, "comfy": { "running": 0, "pending": 0, "localAIJob": false } },
  "missions": { "active": 0, "waiting": 0 },
  "wouldRefuseImage": { "refuse": true, "code": "GPU_OWNERSHIP_UNCERTAIN", "until": "…" }
}
```

Rules:

- `sources.x.state` is `ok`, `failed` or `unknown`. When Ollama's read fails, `text.resident` is `null`, never `[]`;
  when ComfyUI's fails, `image.comfy` is `null`. `state` is then `unknown`. A malformed reply is a failure.
- `policy.keepAlive` is the value in force (`TEXT_KEEP_ALIVE`), so the owner can see `2m` without reading the host.
- `wouldRefuseImage` restates, from the same reads, what admission would say now. `until` is given only when the sole
  reason is a resident model with an `expiresAt`, and it is that model's own expiry as Ollama reports it: a fact about
  the model, not a promise that the GPU will be free then. It is computed by a pure function shared with tests. As built
  (PR 680): the admission check moved unchanged into `app/gpu.js` beside it so tests can run the real one against the
  pure one, and one rule was tightened because it failed open: "Ollama is not running" now needs every address tried
  to have refused the connection, where one refusal among other failures used to be enough.
- Reads reuse `loadedList` (with the malformed case made a failure for this route), the tracker's getters, the
  mission queue's counts and `isImageActive()`. Two short reads (`/api/ps`, `/queue`, 2 s each), single-flight and
  cached for 2 s so a polling screen cannot load Ollama.
- VRAM: ComfyUI's `/system_stats` device figure is added only if it proves reliable on the host; otherwise the field
  is absent. No `nvidia-smi`, no new dependency, no host agent.

Tests: each state from fixtures; each source failing on its own and both failing; a malformed `/api/ps`; `until` present
only in the one case; no non-GET request; the route answering while an image job holds the reservation.

Existing routes stop showing a failed read as zero (`/api/busy?external=1`, `/api/models`, the orchestrator's model
list), each with its consumers checked first (Pi Hub reads `/api/contract/models`, which is already right).

Screen (its own change, after reading appliance-ui `DESIGN.md` at that time): one
"GPU" faceplate on the existing Models page (`view-registry.js` `models`), above the model list. No new page. One line
of state in plain words ("Text model loaded, not in use by Local AI"), the model's name and when it goes, whether an
image could start now and, if not, the reason in one sentence. Stale or failed sources say so. No chart, no countdown
animation, no second copy of facts the model list already shows.

## Phase 1, continued: Local AI's own image jobs after a timeout or a restart

ComfyUI keeps running a prompt after Local AI stops waiting for it, and after Local AI restarts. Local AI must not
treat that as the job having stopped, must not call it someone else's, and must not stop it by interrupting ComfyUI
or clearing its queue (both act on every client's work).

- Local AI submits every prompt under one fixed `client_id` and records the `prompt_id` ComfyUI returns. ComfyUI's
  `/queue` lists both for running and pending prompts, so Local AI's own work can be recognised from ComfyUI itself,
  including after a restart. Nothing new is persisted.
**Shipped in phase 1 (PR 680):** the prompt id is recorded (in memory, at most 20, 24 hours), `/api/gpu` lists the job as
unresolved with how it was recognised (`tracked` by prompt id, or `client_id_only`, which is correlation and not proof:
another instance or client can use the same id), and the refusal says whose job it is. **Not in phase 1:** keeping the
image reservation for such a job (the two bullets below); that is the hold PR of 7 Dec 2026, recorded under "Lifecycle
review" below, and it ships only on the owner's approval of that PR.

- When Local AI stops waiting (timeout), the prompt becomes an **unresolved own job**. While `/queue` still lists it
  the image reservation is kept, so text does not start on a GPU that is still rendering and a new image is refused
  with a reason that says it is Local AI's earlier job. The check is a bounded poll of `/queue` (GET only).
- It resolves when `/queue` no longer lists it. If ComfyUI cannot be read, it stays unresolved: no answer is not
  "finished". The hold on text has an upper bound (the job's own time limit again); past it the reservation is
  released so chat is not blocked for good, the job stays listed as unresolved, and images stay refused while ComfyUI
  shows it.
- After a restart the tracker is empty, which proves nothing. A prompt in `/queue` under Local AI's `client_id` is
  shown as Local AI's unresolved job, not as external work; anything else in the queue stays external.
- One prompt may be removed from ComfyUI's pending list by id (`POST /queue` with `delete`) only if it is Local AI's
  own and still pending. A running prompt is never interrupted in shared mode.

### Lifecycle review, 7 Dec 2026 (after Release B, at `6036cbd3`): what was found and what the hold PR does

Evidence is from fixtures (`tests/gpu-own-image-jobs.test.cjs`); nothing was provoked on the host.

| # | Finding | Kind | Disposition |
|---|---|---|---|
| L1 | Shared mode, image past its time limit: the request answers 500 and its reservation is released at once while ComfyUI's `/queue` still lists Local AI's prompt. `tracker.acquire` then succeeds, so Local AI's own chat, journal or mission starts on the GPU its own image is rendering. Images and text taking turns is the tracker's one guarantee, and Local AI's own work broke it. | Confirmed defect (in code; reproduced by a test that failed before the change). Its effect on the host (VRAM pressure, a slow or failed chat or image) was not measured. | Fixed: the bounded hold below. |
| L2 | After a restart the tracker is empty. A prompt Local AI submitted before it is recognised only by client id. Chat may start beside it. | Risk, accepted. | No hold. A client id is correlation, not proof, and chat is not held for any other client's ComfyUI job either; holding here would be scheduling on an unproven claim. Images stay refused while it is queued (fail closed), `/api/gpu` says `client_id_only`. Proof after a restart would need the prompt id persisted at submit time; not shown to be necessary (a deploy waits for running runs, so a restart mid-image needs a crash). |
| L3 | A hold does not survive a restart (it is in memory). | Risk, accepted. | Same as L2. |
| L4 | A picture ComfyUI finishes after the timeout or a restart is never recorded: the run stays failed and the file stays in ComfyUI's output folder, outside Library. | Confirmed gap, not changed here. | Its own change (adopting a late result needs a rule for runs the owner has already retried). |
| L5 | A client that disconnects mid-image: the request keeps running to its end and the reservation is released then. | Correct as built; pinned by a test. | None. |
| L6 | Exclusive mode interrupts its one graph on timeout and releases at once. | Unchanged; pinned by a test. | None. |

The hold, as built:

- Only a prompt id this process recorded holds anything. The timed-out request hands its reservation to the job; nothing
  new is reserved, and no path creates a hold without a request that was admitted.
- While held: Local AI's text waits exactly as it does behind a running image (`waitIfGpuReserved`), and a new image is
  refused `GPU_BUSY` with "GPU is still held by Local AI's earlier image job…". `/api/gpu` says `image_unresolved`,
  `image.reserved: true`, `image.active: false`, and the job carries `holdsReservation` and `holdUntil`.
- The hold ends when a `GET /queue` (every 5 s, 5 s limit each) answers without the prompt id, or at the bound: the
  job's own time limit again, capped at 15 minutes. An unreadable or malformed queue is not "finished" and ends nothing
  before the bound.
- Cost, stated plainly: after an image times out, chat can be kept waiting up to 7 more minutes (Fast and Quality, one
  image) or 15 more (Best, or several images). Each waiting chat still gives up after its own limit (180 s) with
  "Timed out waiting for GPU". Before this change chat started at once, on a GPU that was still rendering.
- Past the bound the reservation is released, the job stays listed (`holdsReservation: false`), no timer reads ComfyUI
  for it any more, and images stay refused while `/queue` shows it, as in phase 1.
- Not done: no interrupt, no queue change (the pending-delete bullet above stays unbuilt), no unload, no hold for a
  client-id match or another client's work, no persistence, no scheduling. Chat's own error text is unchanged.

## Phase 2: refusals the owner can act on (approved)

- The browser helper keeps `code`, `runId` and `until` from a refusal.
- The Images page and Home say why ("The chat model is still loaded and goes at 18:16") and offer "Try again" that
  reuses the failed run. If waiting is offered it is bounded, cancellable, and re-checks admission each time; it never
  shows a countdown as a promise.
- Foundry stops showing "Working" for a model that is only loaded.

## Phase 3: cooperative scheduling inside Local AI (direction)

- One queue for work Local AI itself starts: an image waits behind Local AI's own text instead of being refused, and
  text waits behind an image with a limit that matches image run times. Fairness: first come, with a cap on how long
  either kind can be passed over.
- Background jobs and the deploy hold use the external-aware check.
- Cancellation reaches `runLocalModel`, journal turns and image runs.

## Phase 4: guarded handoff (direction, highest risk)

Unloading Local AI's own idle model to let an image start needs proof that the model is its own and idle, and
`/api/ps` cannot give that proof while other clients can reach Ollama. Candidate proofs, to be tested before any
design is accepted: Ollama reachable only through Local AI (an access-control change on the host, the owner's call), or
a per-request marker Ollama reports back. Without a proof, shared mode keeps refusing. The check and the unload must be
one step from the tracker's point of view, and any doubt fails closed.

## Phase 5: adaptive retention (direction)

Only after phase 3. Keep-alive chosen from measured cold-load cost (about 6.4 s on this host) and how the owner
actually alternates text and images; an explicit `LOCALAI_KEEP_ALIVE` always wins.

## Not in scope

Multi-GPU, other machines' GPUs, changing Ollama's or ComfyUI's own settings, and any change to Pi Hub or print-lab.
