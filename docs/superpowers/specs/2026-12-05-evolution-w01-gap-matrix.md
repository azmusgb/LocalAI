# Continuous Engineering Evolution: W01 gap matrix

Date: 2026-12-05 · Status: **read-only reconciliation, for owner review**. Nothing here is approved, built or enabled.
Input: `LOCALAI_CONTINUOUS_ENGINEERING_EVOLUTION_SPEC.md` v1.0 (proposed). No repository, runtime, key, schedule or
policy was changed to produce this.

Evidence labels: **source** (read from git at the SHA named), **runtime** (read from the live system today),
**approved** (an amendment merged by the owner), **proposed** (the spec's own idea).

## 1. Revisions

| System | `main` (source) | Live (runtime) | Gap |
|---|---|---|---|
| LocalAI | `fc8bc259` (#671), equals the spec's anchor | `c406736e`, `/healthz` and Pi Hub's `release:localai` agree | `main` is 35 commits ahead of `release`. None touch `app/research`, `app/server/research.js` or the journal; only `evals/local-models/README.md` differs in the areas this spec covers. |
| Pi Hub | `366f52a2` (#452), equals the spec's anchor | `026494a9`, deployed 4 Dec | 9 commits behind: all of A43 C1 (advisory claims ledger). **Claims routes are not live.** |
| Home-MCP | `pi-hub/tools/home-mcp` at `366f52a2`: 9 tools, all `READ_ONLY` (`server.py:166-317`) | This session's `home` server answered `releases` and `decisions` | Installed revision not read: the package has no self-identification tool (the spec's W06). |
| Open work | No open LocalAI PRs; no open owner decisions (A33) | | |

## 2. Amendment status

| Amendment | State | Note |
|---|---|---|
| A31, A32, A33, A35 | approved (source: baseline `## Amendments`, pi-hub `366f52a2`) | A32 D1: phase 3 is a recorder, L1 only. D2: topic budgets before any model call. D4: reader only under section 11. |
| A42 | PR #396 merged 30 Nov; baseline row says "approved when merged" | Only the dry run exists (`scripts/research-page-dry-run.mjs`). `page-text.js` and `robots.js` are **not wired into intake**: nothing in `intake.js` or `server.js` calls them. That matches A42's "dry run first". |
| A43 | **Ambiguous.** PR #435 merged 2 Dec, yet baseline line 3 still reads "A43 proposed" and the amendment's header says "proposed". #452 (C1, advisory) is merged, not deployed. | Needs the owner to say which it is before anything treats A43 as approved (spec D7). |

## 3. What the spec asks for against what exists

| Spec area | Exists (source at `fc8bc259`) | Runtime today | Gap | Smallest next change |
|---|---|---|---|---|
| Outcome records (§1.2, §3.5) | `store.js:316-329` `recordOutcome`; route `POST /api/improve/outcome` (`server/research.js:151-165`) | 0 outcomes recorded (`recommendationPrecision` 0/0) | **Confirmed defect.** `store.js:325` stores `Number(beforeVal) \|\| 0` and `Number(afterVal) \|\| 0`: a missing, NaN or non-numeric value becomes 0. The verdict is the caller's (`store.js:316` defaults it to `validated`) and at `:327` it sets the finding's status. Tests rely on this (`research-promote-server.test.cjs:153,165` record a verdict with no values). No writer field: an outcome cannot be told owner-reported from verified. | W02: reject non-finite values (400), store who wrote it, label existing and owner-typed rows `reported`, never upgrade them. Table has `before_val REAL NOT NULL`, so "unknown" needs either a refusal or an additive column; refusal is the smaller change. |
| Experiments and contracts (§3.5, §4) | `experiments.js` | none planned or run (not read; no rows implied by measures) | `:87` `Number(expectBetterBy) \|\| 0`: an unreadable threshold becomes 0, and `:74` `diff >= 0` then returns **supported for a candidate equal to control**. Higher-is-better only; no guardrails; `Infinity` accepted (`:70` checks `typeof` only); `suiteCommit` not checked as a SHA; no scorer or fixture digest; contract hash is 16 hex chars over a `:`-joined string; `Number(minAcceptableVal)` may be NaN (`:150`). | W04: validate on plan and on record; add direction, guardrails and digests as additive columns. Recorder only (A32 D1). |
| Budgets (§6) | `budget.js`: topic, repository, day, week and Tier 2 caps reserved before the call; unreadable is refused (`:36-41`, `:48-57`) | Caps readable; Tier 2 limit 0; 18 Tier 1 calls, 62,935 chars all-time | **Defect (display).** `weekResets` (`:45`) returns the midnight after the window's *first* day, which is always in the past: live shows `week.*` `resetsAt` `2026-11-30` on 5 Dec. Enforcement is unaffected; a refusal would tell the owner a wrong reset time. | Fix in W03 with a regression test. |
| Reader (§3.2) | `reader-job.js`, wired at `server.js:519`, no tools, budget first | **Enabled.** 283 documents, cursor 283, 18 model calls, **0 findings** (2 too thin, 1 not relevant in the recent list) | The loop has produced no finding, so there is nothing to promote, measure or learn from. Same result A42 was written to fix (282 documents, 0 findings on 30 Nov). | Read the A42 dry-run result; decide whether to build A42's intake step. No new sources first. |
| Sources (§3.2) | `store.js`, `intake.js`, `net-guard.js`, `fetcher.js`, `robots.js` | 4 active, 1 paused, 0 quarantined; 8 of 200 fetches today | Registry lacks the spec's trust class, usefulness statistics and privacy class. Not needed for the pilot. | None until E3. |
| Topics (§3.2) | `topics.js`; budgets read by `budget.js:96-97` (A32 D2 met in source) | not read | No planner, stop rules or branch caps (proposed, E4). | None until after the pilot. |
| Measures (§9) | `measures.js`, `outcomes.js` (ship and defect records, `by` owner or code, unparsable row means `unreadable`) | 5 of 6 measures `noData`; `modelCallsAvoided` 265/283 | Measures exist and are honest about no data. The spec's other six metrics are proposed. | None. |
| Improve ranking (§3.4) | `app/improve.js` score, rank, stage, owner boost | Items carry `score` and `rank` | No readiness conjunction, no score-policy version, no evidence references on items (proposed, W10). | After the pilot. |
| Retrieval benchmark (§10) | `evals/past-work-retrieval/` (10 cases, deterministic scorer with a held-out slice); `journal.js:129` `search` | not run here | Suite exists; no baseline recorded, no pinned contract, 10 cases is small for a 0.05 recall threshold (one case is 0.10). | W04: grow and pin the suite, record a baseline. |
| Atlas incremental index (§3.1) | `app/atlas/contracts.json`, `atlas-releases.js`, `server/atlas*.js` | not read | Snapshot deltas, tombstones, rename lineage: proposed (W07). | Needs an amendment. |
| Missions, claims (§3.6) | Pi Hub A35 ledger live; A43 C1 merged | Claims not deployed | LocalAI has no claims client (W12). | After Pi Hub deploys #452 and A43's status is settled. |
| Home-MCP (§4.2) | 9 read-only tools | working | `mcp_health`, `capabilities`, claims reads: proposed (W06). | Needs an approved interface. |
| Executor, autonomy E2 to E5, planner, runner | nothing | nothing | All proposed; each needs its own amendment (spec D4 to D6, D10). | Not started, by design. |

## 4. Not verified

- The A42 dry-run numbers (not run or read today).
- Whether the PC's `stack.env` sets `LOCALAI_RESEARCH_READER=on` deliberately; the state route says the reader is enabled.
- Experiment, contract and topic row counts on the appliance.
- The installed Home-MCP commit.
- The two existing defects above are read from source and one live value; neither has a failing test yet.

## 5. Decisions that are the owner's

1. **D1** Make this the primary LocalAI initiative, with Improve as its surface?
2. **A43**: approved or proposed? The baseline and the merged PR disagree.
3. **D3** Pilot target. Retrieval is ready to benchmark; the research loop itself has yielded 0 findings from 283 documents, so a pilot that starts from a *finding* cannot start yet. It can start from a deterministic internal signal, which the spec allows (§3.4).
4. **W02** go-ahead: change `recordOutcome` to refuse non-finite values and record the writer. It changes an API's behaviour and three tests.
5. A new amendment (identifier from the maintainers) before any of E2 onward.

## 6. Next, smallest first

1. W02: strict outcome contract (LocalAI, one PR, tests first).
2. W03: weekly reset time fix; read the A42 dry run and report its gain.
3. W04: experiment validation, larger pinned retrieval suite, recorded baseline.
4. Deploy Pi Hub `366f52a2` (A43 C1) only on the owner's word; it is unrelated to W02 to W04.
