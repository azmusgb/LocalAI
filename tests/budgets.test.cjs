'use strict';
// Size budgets for what every page load downloads: index.html and the scripts and stylesheet it references, gzipped
// (the appliance serves them compressed). Measured on 2026-10-16 at 198 KB in all; the budgets allow about 10% growth.
// A PR that goes over should either earn it (raise the number here, saying why in the PR) or trim something.
// When the CSS cleanup shrinks app.css, lower its budget so the space isn't quietly refilled (35.2 KB on 2026-10-16 after
// the first cleanup pass, so 39 KB).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const pub = path.join(__dirname, '..', 'app', 'public');
const KB = 1024;
// 2026-10-17: +10 KB for the Agent World redesign (agent-world-words.js, the phone sheet, crew rows, story, worker card,
// start sheet); its last PR removed the old panels (form, timeline, inspector, history, tabs, side panels): 237 -> 236 KB.
// 2026-10-17: +7 KB (and app.css +2 KB) for the Spreadsheets workbook view: grid, edit review, history and modes.
// spreadsheets.js is loaded with the shell; if the router ever loads page scripts on demand it should move there.
// 2026-10-17: +1 KB: navigation step 5 (#285) put main 0.2 KB over (240.2 KB measured): the strip's scroll-to-a-tab-start
// helper and the Inbox's shared waiting words, on top of the Agent World buildings (#283).
// 2026-10-18: 241 → 242 KB for the saved copy's "Open over Tailscale" and Health's address list (241.7 KB measured).
// 2026-10-18: 242 → 243 KB for Agent World's partial-findings words ("Finished with partial findings", the mission
// note, the Partly done badge): +0.4 KB, 242.0 KB measured.
// 2026-10-18: 243 → 245 KB for the saved copy switching to the other address on its own (offline-copy.js +2.1 KB:
// the probe, the move notice with Cancel, the quiet way back; app.css +0.2 KB): 244.6 KB measured.
// 2026-10-18: 245 → 246 KB (and ui.js 95 → 96 KB) for ☆ Keep (Library holds only what you keep): the run view's Keep
// button, Work's ☆ on chat rows, Library's "take out" wording and the long-answer lookup (+0.7 KB; ui.js 95.3 KB).
// 2026-10-18: 245 → 247 KB (and ui.js 95 → 97 KB) for the Agent World visuals follow-ups: bigger workers on phones, flows
// that leave each door straight to the street, see-through signs over a worker, the building's outline while it goes
// up, cars that stop at crossings, and their test hooks (ui.js +1.7 KB; 246.4 KB measured).
// 2026-10-18: both together (☆ Keep + Agent World follow-ups) measure 247.7 KB, ui.js 97.0 KB: 248 / 98 KB.
// 2026-10-18: 248 → 250 KB (and app.js 35 → 36 KB) for Best's quick preview: the preview setting, the Preview tag, the
// Make the full picture / Keep preview bar and its request logic (+1.4 KB; 249.0 KB measured, app.js 35.3 KB).
// 2026-10-18: 250 → 253 KB for changing a Spreadsheets cell by hand (the inline editor, the phone sheet and its markup,
// the Direct edit review): spreadsheets.js +1.8 KB, index.html +0.2 KB, app.css +0.1 KB; with the Workshop card (#307,
// ui.js +0.7 KB) 252.0 KB measured.
// 2026-10-18: 253 → 256 KB for handing requests to change Local AI itself to Claude Code (self-change.js 1.8 KB: the
// detector and the Hand to Claude suggestion on Home, Agent World and New idea; +0.3 KB elsewhere). main measured
// 249.96 KB before it; about 254.6 KB with it and #308.
// 2026-10-18: 256 → 257 KB for the Workshop display's sign-in words and printer status (card wording from the
// display's real answer, its printer line, the jump to the card, Home's printer line: ui.js +0.6 KB, home.js +0.6 KB; 255.9 KB measured with #309).
// 2026-10-18: 257 → 260 KB: the merge of #311 (delete with Undo, +1.85 KB) kept main's 257 and dropped its own raise and
// the components.js limit; 258.7 KB measured with #313's worker routes.
// 2026-10-18: 260 → 262 KB (and home.js its own 11 KB) for a Needs you that stays short: needs-you.js (1.5 KB, the rule
// Home, Work's Needs you filter and the server share: seen on any device, a day, a retry or a later success), Home's
// cap of 3 rows with See all, failures of one goal as one row, and the printer line above it (260.6 KB measured).
// 2026-10-18: 262 → 263 KB (and ui.js 100 → 102 KB) for the Workshop display's Show sign-in code (the button, the code
// box with Copy, Open portal and Hide, the 60 s hide, the plain-http copy fallback, the not-set-up line: ui.js +1.05 KB,
// app.css +0.2 KB) and its Print stopped wording; 261.9 KB measured.
// 2026-10-19: 263 → 264 KB (and ui.js 102 → 103 KB) for Agent World's lighting and building pass: building fronts
// painted once into cached sprites (framed windows, lobbies with awnings, roof parapets), warm/cool light and a vignette,
// textured grass and streets, glowing lamps, marching flow lines, busy-district brackets and light (ui.js +1.7 KB; 263.6 KB measured).
// 2026-10-19: 264 → 268 KB (and ui.js 103 → 107 KB) for Agent World's bolder pass: the time-of-day sky (the drift, the
// spotlight on the busy district, haze, rays, shadows that follow the sun), cars that read from above, birds, water
// glints, stars and fireflies, hand-off arcs between roofs and the bigger mission-complete moment (ui.js +3.4 KB, app.css
// +0.3 KB; 267.4 KB measured). All drawn in code: no images.
// 2026-10-19: 268 → 271 KB (and ui.js 107 → 109 KB) for Agent World's replay timeline and Retry mission: the slim bar
// under the city (in the sheet on a phone) with Play, times, hand-off/error/finish marks, drag and keyboard scrubbing and
// the speed; Retry mission beside the city when a mission failed or partly failed; the demo's own header (ui.js +2.2 KB,
// app.css +0.3 KB, index.html +0.1 KB; 270.3 KB measured).
// 2026-10-19: 271 → 277 KB for Images › Fix a part (fix-part.js 4.8 KB: the soft ellipse mask from a tap or drag, the
// brush layer over it, the Hands / Face / Ears / Remove object chips, the original-beside-two-versions view with Keep;
// app.js +0.3 KB for its hooks, app.css +0.3 KB, index.html +0.2 KB): about 275.9 KB measured with #339.
// 2026-10-19: 277 → 278 KB for the accessibility pass (prod-a11y, a11y-axe): crew-summary.js (0.85 KB, Agent World's
// crew count for screen readers, kept beside the crew list) and the crew list's list markup (+0.1 KB). The CSS for 44 px
// touch targets paid for itself by folding nine copies of the focus ring into one token (app.css +0.1 KB in all).
// main measured 276.3 KB; this 277.3 KB.
// 2026-10-19: 278 → 280 KB for sign-in's report-only step: signin-report.js (1.1 KB, Health's list of callers that would
// be refused), its card (index.html +0.1 KB) and the cookie renewal on load (app.js +0.05 KB). 279.2 KB measured.
// 2026-10-19: 280 → 281 KB for #350, #351 and #353 together (280.3 KB measured on main 335d452): Home's watchdog rows
// (+0.1 KB) and the 3-line loader for Agent World watch mode (+0.3 KB); watch mode itself loads on first use.
// 2026-10-19: 281 → 282 KB (and ui.js 110 → 111 KB) for Agent World's layer hook: LocalAIAgentWorld.addLayer (reserved
// tiles, ground painted into the cache by state, per-frame overlays, taps, the City services list) and the loader that
// fetches /aw/*.js the first time the city is on screen. Those modules are not in the shell and have their own budget
// below, so the landmarks, Claude Yard and worker talk never add to every page load (ui.js +1.0 KB; 281.3 KB measured).
// 2026-10-20: 282 → 283 KB for the Services page in three groups (Working here, Could add, Outside websites) and the
// Workshop display's own report on its card (ui.js +0.6 KB, app.css +0.1 KB; 282.6 KB measured).
// 2026-10-21: 283 → 284 KB for Spreadsheets larger sheets: column paging beyond 40 columns and Go to a cell or range
// (spreadsheets.js +0.6 KB, index.html +0.1 KB, app.css +0.05 KB; 283.6 KB measured).
// 2026-10-21: 284 → 285 KB (and spreadsheets.js its own 11 KB) for Spreadsheets workbook files: New workbook, Upload
// an .xlsx from the phone, and Download a copy (spreadsheets.js +0.5 KB, index.html +0.08 KB; 284.2 KB measured).
// 2026-10-23: 285 → 288 KB for the Universal Suite Navigation bar (<appliance-nav>, +2.3 KB gzipped).
// 2026-10-24: 288 → 290 KB (app.css 43 → 44 KB, ui.js 112 → 113 KB) for Projects › Print lab: its styles (+0.7 KB),
// its section (+0.1 KB) and the loader that fetches print-lab.js (4.6 KB) only when the page opens (288.9 KB measured).
// 2026-10-28: 293 → 296 KB (and home.js 12 → 13 KB) for Needs you drawn by the kit's renderer, as Pi Hub's is: /ui/needs.css (0.7 KB gzipped)
// and /ui/needs.js (1.9 KB) are the one kit sheet and script Local AI loads, plus home.js's items and click routing (295.9 KB measured).
// 2026-10-27: 292 → 293 KB for Print lab GUI Figma quick wins (observation 3x2 matrix, mobile sheet drag handle, 14px progress track, spool spine contrast clamp)
// 2026-10-28: 293 → 294 KB when Agent World's Main Street strip on Home (#homeStreet markup, its .home-street/.street-chip
// styles and home.js's one mount call, +0.4 KB) met Print lab phase 3 (#417): each fit alone, together 293.2 KB.
// 2026-10-28: 294 → 297 KB merging Needs you (kit renderer) with Main Street on Home: the kit's needs.css + needs.js and home.js's
// items add 2.7 KB to the 294 KB that Main Street (#419) and Print lab phase 3 (#417) need together.
// app.css 46 → 47 KB: the kit's --ui-* aliases (Needs you) met Main Street's strip styles.
// 2026-10-28: 297 → 298 KB for Print lab parameter reconciliation table: requested vs sliced vs observed breakdown,
// volumetric flow caps, and specimen observation verdicts (+0.1 KB; 297.1 KB measured).
// 2026-10-31: 298 → 315 KB and index.html 14 → 16 KB for System › Deployments (#425) and System › Architecture
// (#428: architecture.js 4.3 KB, architecture.css 3.3 KB, their markup), merged without ship; 313.3 KB measured.
// 2026-10-31: app.css 47 → 51 KB: the Deployments and Architecture styles moved into it (one stylesheet).
// 2026-11-01: 315 → 317 KB for the Architecture page's repository and commit picker (Atlas plan PR 3: architecture.js
// +1.9 KB, its markup and styles +0.3 KB; 316.6 KB measured).
// 2026-11-01: 317 → 320 KB and architecture.js 10 → 12 KB for the Architecture page review fixes: a map ordered by
// dependency with sized arrows, a domain view, freshness against the running release, and finding reasons (+2.4 KB).
// 2026-11-02: 320 → 321 KB for System › Settings (navigation update PR 1): its page markup, nav entry and icon
// (+0.2 KB); the cards themselves only moved out of Health.
// 2026-11-05: 324 → 326 KB for framed.js (Pi Hub A4 step 7a: the Assistant inside Pi Hub's shell, +2.2 KB with the
// framed CSS); 324.9 KB measured.
// 2026-11-05: 326 → 334 KB for Agent World on the page anatomy (Pi Hub A7 plan, L3): the kit's page parts
// (/ui/components.css, 3.8 KB) and the faceplate, Needs you here and sources in ui.js; ui.js 114 → 116 KB.
// 2026-11-05: 334 → 335 KB (and home.js 13 → 13.5 KB) for A7 L2: Home's Needs you opens Pi Hub's pages in the shell
// when framed and says the hub's verb (334.2 KB measured).
// 2026-11-06: 337 → 338 KB for A7 L2b's Backlog and Work faceplates and sources lines (337.5 KB measured).
// 2026-11-05: 336 → 337 KB (and app.js 37 → 37.5 KB) for A7 L2b's Projects: the faceplate, rows that open a project as a
// section, the sources line and the shared LocalAIUI.plate/sources helpers the other pages use (336.1 KB measured).
// 2026-11-05: 335 → 336 KB for A7 L2b (Assistant status on the page anatomy: the faceplate, lamp-right rows and the
// sources line; 335.2 KB measured, with the old status cards' dead CSS removed).
// 2026-11-08: 338 → 341 KB and architecture.js 15 → 17 KB for Atlas across repositories
// (cross-system contracts drawer, inspector links, and outgoing calls; 340.4 KB measured).
// 2026-11-09: 341 → 342 KB// 2026-11-09: 341 → 342 KB and ui.js 116 → 117 KB for Connections saying per service when it was last asked and whether it
// answered (ui.js +0.7 KB; main was already at 116.0 KB).
// 2026-11-09: 342 → 345 KB (and home.js 13.5 → 14 KB) for pinned pages (navigation depth, D2): pins.js (2.5 KB), Home's
// Pinned row, the palette's first group and the Pin button's styles (+2.5 KB).
// 2026-11-12: 345 → 349 KB for the kit at 2.21.0 with its values file (Pi Hub A22 1.3, step 13 L3): /ui/tokens.css is
// new in the shell (+1.0 KB) and fourteen kit releases grew components.css (+1.4 KB), needs.js (+0.7 KB) and needs.css
// (+0.1 KB); app.css gave back 0.3 KB with its --ui-* aliases (347.8 KB measured; main was 345.0 KB).
// 2026-11-13: 349 → 350 KB while the stylesheet moves onto the kit's names (step 13, L6 to L9): each cleaned section
// carries a pair of kit-clean markers and the --ds-* definitions stay until the last section reads none (app.css +19
// bytes in L6; L5 landed with 0 bytes to spare), and for Agent World's phone fix that came with L6 (ui.js +0.1 KB: the
// stage follows the header when the page opens before it exists). It comes back down in L10, when the markers and the --ds-* names go.
// 2026-11-15: 350 → 358 KB for the platform map on Atlas (platform capture spec, design item 4): atlas-platform.js
// (+7.2 KB: the graph, the phone list, the table of every edge, the detail and the grouped undeclared calls), its styles
// in app.css (+1.1 KB) and the section in index.html (+0.1 KB); 357.2 KB measured.
// 2026-11-15: 358 → 359 KB and architecture.js 17 → 18 KB for skipped files on the map (the source-note sentence, the
// disclosure of paths, the empty-state sentence; architecture.js +0.55 KB, app.css +0.2 KB).
// 2026-11-15: 359 → 358 KB and architecture.js 18 → 17 KB when the old Between systems list went (its markup, renderer
// and styles; the platform table now says why an edge is not confirmed and names the live releases, atlas-platform.js
// +0.3 KB); 357.5 KB measured.
// 2026-11-15: 358 → 359 KB again (back to where main was) for the Show on map buttons on the Platform map table (atlas-platform.js
// +0.9 KB gzipped: the button, its reason line and the compact styles); 358.2 KB measured, 184 bytes over 358.
// 2026-11-19: 359 → 361 KB and app.js 37.5 → 39 KB for Past work in ⌘K (Pi Hub A28, item 3): the debounced journal
// search, its hit rows, its searching and failed states with Try again, and the palette's states moved out of the listbox
// (app.js +1.45 KB, app.css +0.23 KB, ui.js and index.html +0.1 KB; main had app.js 37.45 KB, 50 bytes under its
// limit). 358.6 KB on main, 360.4 KB measured; app.js 38.9 KB.
// 2026-11-19: 359 → 361 KB for Past work (memory-core PR 3, A28): the composer mode, the run body with its answer,
// citations, the entries it read and Delete on each (run-bodies.js +1.5 KB, home.js +0.2 KB, app.css +0.1 KB; 360.8 KB measured).
// 2026-11-19: 361 → 362 KB (and run-bodies.js its own 11 KB) for Past work's review fixes: Try again on a failed answer,
// the line naming a source it couldn't read, Workshop links for prints, deleted entries shown as deleted after a reload
// (run-bodies.js +0.8 KB to 10.7 KB; 361.8 KB measured).
// 2026-11-19: 362 → 363 KB for Past work's UI review: citation rows and the Workshop link at touch size, and failed
// Delete / Try again said in a kit bad notice beside them, not muted text (run-bodies.js 10.9 KB; 370,701 bytes measured).
// 2026-11-19: 363 → 364 KB when Past work met Past work in ⌘K on main: each fit its own raise, together 372,521 bytes
// (363.8 KB) measured; app.js 38.9 KB, run-bodies.js 10.9 KB.
// 2026-11-19: 364 → 365 KB for answer feedback (Good answer / Not right under an answer): the loader that fetches
// answer-feedback.js the first time an answer is drawn (components.js +0.19 KB), the control's and the Models section's
// styles (app.css +0.2 KB) and its hook in the chat and Past work bodies (run-bodies.js +0.03 KB). The control itself
// (answer-feedback.js, 3.1 KB) and the Models section (model-routing.js) load on demand. Main had 215 bytes left;
// 372,949 bytes (364.2 KB) measured.
// 2026-11-19: 364 → 366 KB, app.js 39 → 40 KB and run-bodies.js 11 → 11.2 KB for project Memory in chat (owner approved
// raises up to about 367 KB for the batch): the line under a chat answer ("Used 3 notes from …" / couldn't read them, a
// 44 px link), the Memory tab's "Use these notes in chat" switch with its saving and failed states, Shared staying chosen,
// and the notice for a link to a deleted project with Save memory disabled and its reason (run-bodies.js +297 bytes, app.js +924, index.html and app.css about
// +0.2 KB). main had 372,521 bytes with app.js 39,836 (100 bytes under its limit); 374,037 bytes measured, app.js 40,760,
// run-bodies.js 11,409.
// Together with answer feedback (merged first): 374,476 bytes (365.7 KB) measured.
// 2026-11-19: owner facts (PR 1) fit the 366 KB above with project Memory in chat (374,521 bytes measured; index.html 17,404): Memory's
// "About you and the house" section in index.html, its styles, ui.js's page-script loader taking /owner-facts.js too
// (owner-facts.js, 4.3 KB, loads when Memory first opens) and app.js keeping facts out of the shared notes. run-bodies.js
// 11.2 → 11.3 KB for the facts line under a chat answer (used / left out for a cloud model / couldn't be read; +105
// bytes; 11,545 measured with answer feedback's hook, of an 11,571 limit).
// 2026-11-19: 366 → 367 KB once owner facts met answer feedback and project Memory in chat on main: each fit 366 alone,
// together 375,036 bytes (366.25 KB) measured. Within the owner's approved raise to about 367 KB for this batch.
// Folding the facts group so Memory's notes stay on a phone's first screen: 375,048 bytes measured.
// 2026-11-19: suggested facts (owner facts PR 2) fit 367 KB with no raise: Memory's Save / Edit / No live in the
// on-demand owner-facts.js, and the line under a chat answer in fact-suggestion-line.js, loaded by the on-demand
// answer-feedback.js. The shell grows only by app.css: the line's styles and the suggestions' block in the folded group
// (+159 bytes over owner facts' final 375,190); 375,349 bytes measured.
// 2026-11-19: 367 → 368 KB, components.js 11 → 11.5 KB and home.js 14 → 14.2 KB for failed reads that look failed (A28):
// a quiet refresh that fails on Work or Home's Recent keeps the rows and says they are stale (LocalAIUI.staleNotice,
// components.js +260 bytes; work.js +248, home.js +122; the two notices in index.html), and Improve's In progress says
// it couldn't check Claude's sessions (improve.js +148). main had 375,349 bytes, components.js 57 and home.js 15 bytes under
// their limits; 376,174 bytes (367.4 KB) measured, components.js 11,467, home.js 14,443.
// Same day, within 368 KB: home.js 14.2 → 14.3 KB for the bell's checking and couldn't-check states and Needs you's
// stale notice (home.js +155 bytes, ui.js +~0.1 KB inside its limit, app.css and index.html a rule and a notice each); 376,631 bytes, home.js 14,598, ui.js 119,770 measured.
// Same day, 368 → 369 KB and home.js 14.3 → 14.5 KB for the UI review of that change (approved in review 19 Nov; 138 bytes over
// 368 KB, home.js 155 bytes over 14.3 KB): one notice and a "Local AI's runs" sources part for Needs you and Recent, a stale
// running row drawn Unknown without its bar (components.js runCard), the kit's age words, and a caption on the faceplate's
// "—". 376,970 bytes measured, home.js 14,798, components.js 11,675.
// 2026-11-19: 369 → 370 KB for this browser's sign-in (sign-in A2): signin-report.js (whoami at load; the notice under
// the strip, only while sign-in is required; "Pair this browser to see this. Approve the code on your Mac." and the one
// Pair action where a read or save was refused), components.js (fetchJson's .signIn, loadInto's sign-in state), app.js
// (⌘K's Past work state, its own whoami dropped), improve.js and app.css. main had 377,025 bytes (831 under 369 KB);
// 378,849 bytes (370.0 KB, 31 under) after the UI review, ui.js 119,931 (its own 118 KB below).
// 2026-11-20: 371 → 372 KB (app.js 40 → 40.5 KB, run-bodies.js 11.3 → 12.5 KB) for PR #588 chat cancel timeouts
// and retry controls (+0.8 KB across run-bodies and app.js). 380,264 bytes measured.
// 2026-11-20: 372 → 375 KB (run-bodies.js 12.5 → 14 KB) for Amendment A30 Phase 4 action cards and hand-off links.
// 2026-11-21: within 375 KB: home.js 14.5 → 14.8 KB and index.html 17 → 17.1 KB for Home saying when Improve or the approvals
// can't be read (A28): their sources parts and a note under Needs you saying what it may be missing (home.js +344 bytes
// after sharing one sources helper with the runs and Pi Hub parts; index.html +37 bytes). main had home.js 14,811 and
// index.html 17,406; 377,406 bytes measured, home.js 15,155 (at its limit), index.html 17,443.
// 2026-11-23: 375 → 378 KB for the kit at 2.27.1 (A34 P0 decision 6, A27 step 2a): needs.js +2,436 bytes and needs.css
// +441 bytes gzipped for kit 2.27.0's Decisions group, which the shell loads with the rest of needs.js though Local AI
// does not draw it yet. 385,687 bytes (376.6 KB) measured after the sync alone; main was 382,810.
// Same change, 378 → 379 KB, ui.js 118 → 118.5 KB and index.html 17.1 → 17.2 KB for System as one page of cards (A27
// step 2a): the card pages, the way back on each card's page and the tool cards' status line (ui.js +847 bytes), the
// System section and its menu entry (index.html +78), the card styles (app.css +158) and the registry's cards and kit
// aliases (view-registry.js +260). main (#619) had 383,544 bytes, ui.js 120,219, index.html 17,466; 387,764 bytes
// (378.7 KB) measured, ui.js 121,066, index.html 17,544.
// 2026-11-25: 379 → 380 KB for the kit at 2.31.1 (#625): the synced stylesheets and scripts grew the shell to 379.6 KB
// gzipped (main failed this test with only the kit sync added); nothing else changed.
// 2026-11-25: within 380 KB: the phone shell fixes (measured tab bar, strip and composer heights, the bell count beside
// its icon) measure 379.7 KB gzipped on top of the kit at 2.31.1, so the budget does not move.
const TOTAL = 385 * KB;
// +2 KB on 2026-10-17 for System › Spreadsheets (spreadsheets.js and its markup), which replaced the separate GridCraft page;
// +1 KB on 2026-10-26 when the print lab page (#403) and the cloud model controls (#402) met: each fit alone, together
// 290.4 KB (the composer's two toggles, "Answered by" and the lab page's styles; the Cloud models card loads on demand)
// 2026-10-26: 291 → 292 KB (and home.js 11 → 12 KB) for one Needs you on every screen: Home also lists Pi Hub's items
// (needs-you.js hubRows/byTone +0.3 KB, home.js +0.3 KB; 291.3 KB measured).
// 2026-10-17: +1 KB: main was 41 bytes over after the navigation PRs (#270), and showSheet (components.js) adds 0.15 KB.
// 2026-10-17: 238 → 236 KB after navigation step 4 removed the desktop page list, the phone section sheet and the in-page
// tab rows (234.9 KB measured).
// 2026-10-17: ui.js +1 KB for the ArtCraft card on Services (live status and its Open button).
// 2026-10-18: 236 → 238 KB for the Agent World visuals pass (signs on the roofs, bubbles that step aside, flows along
// the streets: 236.5 KB measured); the pass as a whole aims at no more than +6 KB.
// 2026-10-18: 238 → 240 KB (and ui.js 93 → 95 KB) for its last part, district buildings and the ground: silhouettes
// and props, shadows, lit windows, sidewalks, crossings, lamps, benches, trees (239.1 KB measured; +4 KB for the pass).
// 2026-10-18: ui.js 98 → 99 KB for Agent World's start sheet offering Hand to Claude (+0.1 KB; main was 97.9 KB, this
// measures 98.0 KB). The suggestion itself lives in self-change.js.
// 2026-10-18: ui.js 99 → 100 KB for Agent World workers walking out of their door and along the streets with square
// turns (routeToTarget and its street legs, +0.8 KB); with the Workshop printer line (#312) ui.js measures 99.5 KB.
// 2026-10-19: app.css 41 → 42 KB and index.html 13 → 14 KB for Spreadsheets' live steps while a request runs (the list
// and its four rules: app.css +62 bytes, index.html +48 bytes; main had 4 and 16 bytes left). spreadsheets.js +0.4 KB.
// 2026-10-19: ui.js 109 → 110 KB for spreadsheet requests in Work: their rows and #run links open Spreadsheets (+0.1 KB;
// main had 44 bytes left).
// 2026-10-20: ui.js 111 → 112 KB for pairing the Workshop display from Services (Pair display: the code box and its
// status poll, +0.3 KB; 111.2 KB measured).
// 2026-10-24: app.css 42 → 43 KB: the suite bar's styles moved there from appliance-nav.js (the hub loads one
// stylesheet and injects none); the shell total is unchanged.
// 2026-10-27: app.css 45 → 46 KB for the print lab page taking over from the Mac's page.html: spool colour edge and dot,
// plans, AI readings, the reference wipe and the changed-card highlight (+0.35 KB; 45.3 KB measured).
// 2026-10-26: app.css 44 → 45 KB for the print lab page's buttons, live print, camera, thumbnails, viewer, Compare and
// checklist (+0.8 KB, less the retired .lab-shots rules); their scripts load on demand and stay out of the shell.
// 2026-11-01: ui.js 113 → 114 KB (System's Advanced tab: the sub strip and its click handler, the Pi Hub link in the header) and
// app.js 36 → 37 KB (singular counts and the Projects summary line replacing four tiles), from the UI critique pass.
// 2026-11-02: 321 → 324 KB and architecture.js 12 → 15 KB for the Architecture page redesign (the plate): its layout,
// lens painting, pinned findings, the module trace and the inspector's Uses and Used by lists (architecture.js +2.1 KB;
// app.css +0.1 KB, its Atlas section rewritten in one pass without the layered overrides; 321.8 KB measured).
// 2026-11-02: index.html 16 → 17 KB for the navigation update: the Settings and Tools pages, the Spreadsheets chip and
// mode, and Home's On Pi Hub line (16.1 KB measured).
// 2026-11-19: ui.js 117 → 118 KB for the Claude Code page's sign-in state (its board api() marks .signIn; Activity says
// to pair, the live chip says "not read") and the pairing card's words: +134 bytes over main's 119,797 (11 under 117 KB);
// 119,931 measured. The shell total stays within 370 KB (378,849 bytes).
// 2026-11-26: 380 → 384 KB for the appliance-ui kit sync 2.31.3 → 2.35.1 (ui/components.css +1.6 KB and ui/needs.css +0.4 KB
// gzipped: the page, tabs, table, decision and provenance parts); 382.7 KB measured, so 1.3 KB is left.
// 2026-11-27: 384 → 385 KB for the appliance-ui kit sync 2.37.0 → 2.38.0 (ui/components.css +0.4 KB gzipped: the
// forced-colours rules); main with only the sync added failed this test at 384.1 KB measured, so 0.9 KB is left.
// 2026-11-28: the Agent World city moved out of ui.js into agent-world-city.js (a no-visual-change split so the kit's literals
// check can allow-list the city art): ui.js 118.5 → 76 KB, agent-world-city.js 42.5 KB; same code, loaded in the same order.
const PER_FILE = { 'ui.js': 76 * KB, 'agent-world-city.js': 42.5 * KB, 'components.js': 11.5 * KB, 'app.css': 51 * KB, 'app.js': 40.5 * KB, 'index.html': 17.2 * KB, 'home.js': 14.8 * KB, 'spreadsheets.js': 11 * KB, 'architecture.js': 17 * KB, 'run-bodies.js': 14 * KB };
const OTHER = 10 * KB; // any other module the shell loads

const gz = f => zlib.gzipSync(fs.readFileSync(path.join(pub, f)), { level: 9 }).length;
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const shell = ['index.html', ...[...html.matchAll(/<(?:script|link)[^>]*\s(?:src|href)="\/([^"]+\.(?:js|css))"/g)].map(m => m[1])];
const sizes = Object.fromEntries(shell.map(f => [f, gz(f)]));
const kb = n => `${(n / KB).toFixed(1)} KB`;

test('the app shell stays within its total download budget (gzipped)', () => {
  const total = Object.values(sizes).reduce((a, b) => a + b, 0);
  assert.ok(total <= TOTAL, `app shell is ${kb(total)} gzipped, over the ${kb(TOTAL)} budget: ${Object.entries(sizes).map(([f, n]) => `${f} ${kb(n)}`).join(', ')}`);
});

test('each shell file stays within its own budget (gzipped)', () => {
  const over = Object.entries(sizes).filter(([f, n]) => n > (PER_FILE[f] ?? OTHER)).map(([f, n]) => `${f}: ${kb(n)} > ${kb(PER_FILE[f] ?? OTHER)}`);
  assert.deepEqual(over, []);
});

// Agent World's on-demand modules (app/public/aw/*.js): fetched by ui.js only once the city is on screen, so they stay
// out of the shell's budget and have their own: 12 KB in all and 4 KB each, gzipped.
const AW = fs.readdirSync(path.join(pub, 'aw')).filter(f => f.endsWith('.js')).map(f => 'aw/' + f);
const awSizes = Object.fromEntries(AW.map(f => [f, gz(f)]));
test("Agent World's on-demand modules stay within their own budget (gzipped)", () => {
  assert.ok(AW.length >= 1, 'app/public/aw has its modules');
  const total = Object.values(awSizes).reduce((a, b) => a + b, 0);
  assert.ok(total <= 12 * KB, `on-demand modules are ${kb(total)} gzipped, over 12 KB: ${Object.entries(awSizes).map(([f, n]) => `${f} ${kb(n)}`).join(', ')}`);
  assert.deepEqual(Object.entries(awSizes).filter(([, n]) => n > 4 * KB).map(([f, n]) => `${f}: ${kb(n)} > 4.0 KB`), []);
  assert.deepEqual(AW.filter(f => f in sizes), [], 'no on-demand module is loaded by the shell');
});

// Main Street's modules (app/public/street/*.js): fetched by home.js only when Home shows the street, so they stay out
// of the shell's budget and have their own: 60 KB in all and 8 KB each, gzipped. The street is drawn in code at the art
// bar (docs/superpowers/specs/assets/2026-10-27-agent-world-art-bar.html): rounded bricks with highlights, steel and
// glass gradients, light rays, glow, soft shadows, workers with props, smoke and fire, for ten buildings with a scene of
// the work inside each. Vector art at that level is several times the size of the old city's landmarks, hence 60 KB.
// art.js keeps that cost shared: reusable helpers with parameters, never per-building code.
// 2026-10-28: 48 → 60 KB for PR 3: ten buildings, cars and night at the art bar, and common.js's shared helpers. On demand, not shell.
const STREET = fs.readdirSync(path.join(pub, 'street')).filter(f => f.endsWith('.js')).map(f => 'street/' + f);
const streetSizes = Object.fromEntries(STREET.map(f => [f, gz(f)]));
test('Main Street modules stay within their own budget (gzipped)', () => {
  assert.ok(STREET.length >= 1, 'app/public/street has its modules');
  const total = Object.values(streetSizes).reduce((a, b) => a + b, 0);
  assert.ok(total <= 60 * KB, `Main Street modules are ${kb(total)} gzipped, over 60 KB: ${Object.entries(streetSizes).map(([f, n]) => `${f} ${kb(n)}`).join(', ')}`);
  assert.deepEqual(Object.entries(streetSizes).filter(([, n]) => n > 8 * KB).map(([f, n]) => `${f}: ${kb(n)} > 8.0 KB`), []);
  assert.deepEqual(STREET.filter(f => f in sizes), [], 'no Main Street module is loaded by the shell');
});

test('the budget covers the files the shell really loads', () => {
  for (const f of ['ui.js', 'app.js', 'app.css']) assert.ok(f in sizes, `${f} is loaded by index.html`);
});

// Spacing lives in the stylesheet (plan E6): .stack-8/12 and .grow, not one-off style="" attributes. The Missions view
// (#agents) keeps its own markup until its redesign.
test('no inline style= in index.html', () => {
  const owner = html.slice(0, html.indexOf('<section id="agents"')) + html.slice(html.indexOf('<section id="automationStudio"'));
  assert.deepEqual([...owner.matchAll(/<[a-z][^>]*\sstyle="[^"]*"[^>]*>/g)].map(m => m[0].slice(0, 80)), []);
});

// Type sizes and radii (plan E6, then the kit's scale): no font size or radius outside Missions is written in px; each
// comes from a token. The tokens were app.css's own --ds-* (five steps from 13 px) and are the kit's --ui-* now, whose
// smallest step, for meta lines only, is 12 px (DESIGN.md, Type).
test('font sizes and radii come from the kit\'s scale', () => {
  const css = fs.readFileSync(path.join(pub, 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const missions = /awc|agent-|#agents|mission-|route-|timeline-(step|vertical|dot)|inspector|evidence-|history-(row|state)|result-card|routing-rationale|mini-plan|execution-output|agent-world/;
  const stray = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim(); if (sel.startsWith('@') || sel.startsWith(':root') || missions.test(sel)) continue;
    for (const d of m[2].matchAll(/font-size:\s*([^;]+)|\bfont:([^;]*?\d+(?:\.\d+)?px)/g)) if (/\d+(?:\.\d+)?px/.test(d[1] || d[2])) stray.push(`${sel.slice(0, 60)} { ${d[0]} }`);
    for (const d of m[2].matchAll(/border-radius:\s*([^;]+)/g)) if (/\b(?:[1-9]|[1-9]\d)(?:\.\d+)?px\b/.test(d[1])) stray.push(`${sel.slice(0, 60)} { ${d[0]} }`);
  }
  assert.deepEqual(stray, []);
  assert.doesNotMatch(css, /--ds-/, 'no --ds-* name is defined or read');
  const sizes = Object.values(JSON.parse(fs.readFileSync(path.join(pub, 'ui', 'tokens.json'), 'utf8')).size);
  assert.ok(sizes.length >= 5 && Math.min(...sizes) >= 12, 'the kit\'s steps, the smallest 12 px');
});
