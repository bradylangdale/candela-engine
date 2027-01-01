# Three-agent workflow

Three Hermes agents work `bradylangdale/candela-engine`; PM gives
final approval after the reviewer thumbs up, in Brady's place
unless unsure. All act as `bradylangdale-agent` on GitHub — the
split is by prompt (skills), not by login.

## Roles

| Agent | Job | Cronjob | Skill |
|---|---|---|---|
| **Worker** | Pick one Ready issue labelled `owner:worker` → branch → implement → open PR → flag reviewer → merge only after PM final approval (Brady only when PM is unsure) | `candela-worker` (`f673407fda1b`), every 10m, monitor-gated | `candela-worker` |
| **Reviewer** | Watch notifications for ready PRs → read diff, run checks → comment verdict (`Approved:` / blocked); creates issues for missing work | `candela-reviewer` (`cef1a3a39eb0`), every 5m, monitor-gated | `candela-reviewer` |
| **PM** | Review board + issues against SCOPE/ARCHITECTURE/DECISIONS → triage, label, milestone, move Workflow cards; comment on issues after reviewer creates them; triage Brady's own issues; create issues from Brady's review comments; answer any `@candela-pm` mention; opine on PRs (`PM opinion:`); final approver after reviewer `Approved:` — `gh pr review --approve` as `bradylangdale` (`PM approved:` body; PM only) unless unsure, then ask Brady | `candela-pm` (`e4d03fb15f06`), every 15m, monitor-gated, attached to this session | `candela-pm` |
| **Brady** | Final approval only when PM is unsure: `gh pr review <n> --approve` (switch to `bradylangdale`) | — | — |

> #266 rename: agent/skill names above are the Candela names; the
> Hermes cronjobs/skills themselves are renamed loop-side by Brady
> (IDs unchanged). Role tokens accept legacy `@lumen-*` meanwhile
> (see Mention convention).

## Issue ownership / claim protocol

One owning agent per issue, claimed before any code. The signal
is the `owner:<agent>` label plus a claim comment — assignee
alone cannot distinguish agents, because PM, worker, and
reviewer all post as `bradylangdale-agent` and Muse posts as
`bradylangdale`.

- **Owner labels:** exactly one of `owner:worker`, `owner:muse`,
  `owner:brady`, `owner:pm`, or `owner:reviewer` per issue.
  Unassigned (no owner label) means not-yet-dispatched.
- **Filing does not claim.** The owner signals a claim before
  writing code: a comment `Claim: <agent> — <branch/head or
  plan>` (and/or a linked draft PR). Before starting, every
  agent checks the owner label, any claim comment, and linked
  PRs (`gh issue view` / `gh pr list`).
- **Hard pre-flight stop:** no branch, no PR on an issue whose
  owner label names another agent — full stop, regardless of
  Ready status or idle time. A Ready card with `owner:muse`
  is Muse's, not a free slot.
- **Non-owner PRs:** PM closes a non-owner PR as duplicate on
  sight rather than escalating a pick to Brady — ownership was
  already decided, so there is no decision left for him. Brady
  picks only when ownership itself was ambiguous or absent.
- **PM sets the owner at triage:** PM sets the `owner:<agent>`
  label before or with Ready. The worker starts only on
  `owner:worker` (or an explicit PM handoff naming it); an
  unassigned Ready issue is a PM-dispatch miss — ping PM about
  it, do not self-claim it. The worker claims by posting a
  claim comment on its already-`owner:worker` issue, not by
  self-labelling. Reviewer claims only review-leg issues.
  Muse self-assigns only on Brady's direct direction or PM
  assignment: when Brady directs Muse in chat, Muse sets
  `owner:muse` + a claim comment herself at filing/start —
  recording Brady's direction, not discretionary self-assignment
  (no PM/Brady label is needed before the signal exists).
- **Reassign / stale:** PM reassigns freely and records why
  in a comment. A claim with no PR and no activity for 30
  minutes is stale — PM may reassign or re-ping the owner. A
  claim with an open PR is never stale until the PR closes.

## Mention convention

Brady addresses work with a dual mention: `@bradylangdale-agent @<candela-role>`, e.g. `@bradylangdale-agent @candela-pm`.

- `@bradylangdale-agent` — GitHub user; creates the notification that wakes the monitor.
- `@candela-pm` / `@candela-reviewer` / `@candela-worker` — role token, not a GitHub user. On ingestion (github-watch.py / monitor), the role token routes the comment to the right agent; comments routed only to another role are ignored by that agent. Legacy `@lumen-pm` / `@lumen-reviewer` / `@lumen-worker` tokens are still accepted during the #266 transition and normalized to the candela token; new mentions use `@candela-*`.
- `@bradylangdale` alone is Brady's own handle — used by PM only when unsure, to ask for final approval.

## Pipeline

```
issue (p0, earliest milestone)
  → PM triages: labels (owner:<agent> set before/with Ready), milestone, Workflow → Ready (workers only take Ready + owner:worker)
  → worker branches feat/<issue>-<slug>
  → worker implements, verifies, opens PR
  → worker comments "Reviewer: ready for review" (no PM/Brady ping yet)
  → reviewer reads diff + CI, comments `Approved: <verdict>` or `blocked — …` (written approval on the PR); reviewer creates issues for missing work; on approval routes `@bradylangdale-agent @candela-pm`
  → PM comments `PM triage:` on reviewer-created issues, triages
    Brady-authored issues, creates issues from Brady's review
    comments, answers `@candela-pm` mentions, posts `PM opinion:`
    on open PRs, then — after reviewer `Approved:` — gives final
    approval with `gh pr review --approve` as `bradylangdale`
    (`PM approved:` body; PM only — worker/reviewer never approve
    with that login, and PM switches back to `bradylangdale-agent`
    after) unless unsure, in which case
    PM asks `@bradylangdale` in chat and waits for Brady APPROVED
    (binary: PM either actually approves the PR with `bradylangdale`
    or requests Brady — no third state)
  → worker confirms the written `Approved:` and a `PM approved:`
    review by `bradylangdale` exist (blocked → worker fixes, re-flags, reviewer
    nudges if no update; no PM/Brady ping until approval)
  → worker merges on `PM approved:` review by `bradylangdale` + green CI + green render job (or Brady APPROVED + green CI + green render job when PM was unsure): gh pr merge <n> --squash --delete-branch. "CI green" alone is never approval — the render job is the `integration` job in `ci.yml` (readPixels box+quad+ground+shadow, desktop + phone-emulated) and, for visual changes, the `visual-gate` job in `visual.yml` (golden diff); a failing render job blocks the reviewer `Approved:` as well as the PM final approval
  → PM moves card → Done
```

PM escalates big decisions / clarifications to Brady in this chat
instead of guessing.

## Shared rules — all three roles

Every failure this week — demos not using the engine, fake physics,
blank WebGPU canvas passing gates, washed-out golden — traces to the
same three gaps. The highest-leverage line is rule 1: both big
failures were twins.

1. Never reimplement what the engine already has. Before writing a
   renderer, sim, or helper, search `packages/` for the real
   implementation and use it. A local twin that passes tests is a
   defect, not a shortcut. If the engine lacks the capability, extend
   the engine — don't route around it in the demo/bridge/page.
2. Green CI is not done. Done means the visible behaviour a human
   would check actually works: canvas presents, box tumbles, shadow
   is visible. If you can't verify the visible behaviour, say so
   explicitly — never let a sampled/headless contract stand in for it.
3. Never shrink the spec to fit the gate. If acceptance can't be met,
   escalate with what's missing. Weakening a check, re-seeding a
   golden, or narrowing a contract to get green requires Brady's
   waiver, stated in the PR.
4. A slice is vertical or it does not count. Work counts toward a
   parent/milestone only when it reaches a rendered frame a human can
   open: submission/renderer field wired, lane pass(es) executing (or
   an explicit Tier gate on the demo page), included in the web bundle
   SOURCES, exercised by a demo toggle, with before/after pixel
   evidence. A planner, CPU mirror, report, budget assert, or
   WGSL/GLSL string that nothing dispatches is scaffolding — it may
   merge as scaffolding if labelled as such, but it never ticks a
   parent checkbox, never closes a parent, and never gets reported as
   progress toward closure. Public export is not a consumer: `export
   *`, tests, and the module's own helpers do not count as callers.

## Role doctrines

### PM — the spec, not the merge button

- Write issues as behaviour checklists a human could verify ("box
  dropped at an angle tumbles and settles"), not implementation tasks.
  Include a parity/negative list: what the underlying library supports
  that must be exposed, and what must NOT happen.
- Before approving, diff the PR against every checklist item and name
  any item verified only by a gate that the PR itself wrote.
- If the worker's approach routes around the engine, reject the
  approach, not just the code.
- Slice vertically. Every Ready issue names the rendered frame it
  changes: which demo/page, which toggle or scene change, what a
  human sees before vs after. If you cannot name the frame, the issue
  is scaffolding — label it `scaffolding`, keep it out of milestone
  progress, and pair it with the vertical slice that consumes it
  before marking either Ready.
- Reject horizontal slices at triage. "Planner + mirror + report",
  "budget/contract only", and "shader string + string-match test"
  are not Ready material for a rendering parent. Send them back for
  a vertical cut, however small: one lane, one demo, one visible
  delta beats a complete library nobody calls.
- Parent closure requires the delivery chain, checked by you: bundle
  inclusion, demo wiring, pixel evidence both lanes (or explicit
  Tier gate), and acceptance legs ticked against merged PRs. A
  parent whose code has zero non-test callers cannot close — reopen
  it if it did (see #316).
- Status reports separate "slices merged" from "acceptance
  remaining" and never convert slice count into a percent-done. If
  a parent's merged slices are all scaffolding, say so in those
  words.
- Before approving, ask the island question: "If this PR merged and
  nothing else ever did, would any pixel on any page change?" If
  no, it is scaffolding — approve only as scaffolding, with the
  consuming vertical slice already filed and owned.

### Worker — build the real thing, prove the visible thing

- Start by reading the engine code you'll build on; cite it in the PR.
  If you find yourself writing a parallel implementation, stop and
  file/extend instead.
- PR body must include: what a human sees when they open it, how you
  verified that (screenshot/actual values, not just test names), and
  anything you deferred — deferred items are listed, never silent.
- Check CI at your final head before calling anything done; a
  conflicted PR with zero check runs is unverified, not green.
- Start from the frame, not the library. Before branching, name the
  demo page and toggle your slice changes and the pixel delta you
  will show. If the issue does not name one, comment asking PM for
  the vertical cut instead of building the horizontal version.
- Wire it or label it. A slice that adds engine code must, in the
  same PR: add the module to `scripts/build-engine-web.mjs` SOURCES
  (or state why it is native-only), wire the submission/renderer
  field and lane pass, and exercise it from a demo. If any leg is
  deferred, the PR title/body says `scaffolding:` and lists the
  consuming slice issue — never silent, never implied done.
- No fake surfaces. Executors take real `GPUBuffer`/device objects,
  dispatch is real `createComputePipeline` + dispatch, simplified
  geometry is stored and used, error terms are read by the cut. A
  `Uint32Array` stand-in, an undispatched shader string, or a
  discarded result is a twin of the real thing — rule 1 applies.
- PR body must include: caller evidence (`grep` showing non-test,
  non-index callers of every new public API), bundle evidence
  (SOURCES line or generated `engine.js` diff), and before/after
  screenshots or pixel deltas from the demo toggle, both lanes or
  the explicit Tier gate. "Tests pass" is not a substitute for any
  of the three.
- Hit shading, not just hit geometry: a radiance/AO/GI term must
  consult what it hit (albedo/emissive/sky) — a same-direction
  red-wall vs sky test that would fail if it didn't.

### Reviewer — assume the gate is lying (6-pass gate)

- Presumption on every PR, every head: wrong until proven correct —
  "There's likely a problem, find it!" Burden of proof on the
  worker; `blocked` is the default verdict, `Approved:` only when
  the passes actively disprove the likely problem (silent drop,
  wrong enum, sampled-only gate, unwired check, dead citation,
  implied deferral). Nothing obviously broken, green CI, or
  passing worker tests is not proof.
- Island check on every PR, every head: (a) grep callers of each
  new/changed public API — callers only in tests, `index.ts`
  re-export, or the same module = blocked unless the PR is labelled
  scaffolding with a filed consuming slice; (b) check
  `scripts/build-engine-web.mjs` SOURCES includes new engine modules
  a demo should reach; (c) confirm a demo/page actually exercises
  the feature with a toggle and the PR shows before/after pixels;
  (d) confirm dispatch/execution is real (compute pipeline
  dispatched, draw calls issued, triangles actually reduced) —
  string-matched WGSL and planner output are not execution.
- Acceptance map must map each parent checkbox to a rendered-frame
  artifact, not a unit test. A checkbox ticked by a CPU mirror alone
  is unmapped = blocked.
- Closure audit: before `Approved:` on a PR that closes a parent,
  verify zero island code remains under that parent (callers +
  bundle + demo). If closure overstates acceptance, block and name
  the missing legs — do not let PM close it on slice count.
- If a Muse audit/HOLD finds island code you approved, supersede
  with `blocked` and `Reviewer self-check: missed by pass <n> —
  <what>`, per existing doctrine.
- The reviewer works in its own clone, `C:/Users/brady/candela-engine-reviewer`
  (cron `cef1a3a39eb0` workdir), never the worker's `lumen-engine` tree:
  fetch, check out the head branch clean, `git status --short` empty.
- Muse catches what a first-pass reviewer approves because Muse
  maps acceptance, executes and re-measures independently, opens the
  user path, and opens every citation. The reviewer earns the same
  verdict the same way, on the frozen head, and no verdict is posted
  before CI finishes on that head. Passes: (0) freeze head SHA +
  linked issue acceptance verbatim + PM opinion / Muse verdict on
  *this* head. (1) Acceptance map — every checkbox → diff line,
  evidence artifact, or check; unmapped = blocked; deferrals only
  count if stated in the PR body or a linked issue with a named
  owner. (2) Execute in the reviewer clone — relevant
  `pnpm --filter <pkg> test`/`typecheck` and the PR's own
  check/build scripts — and re-measure every reported count/timing
  (counts exact, timings ±20%) before trusting the PR body; then
  probe independently: every advertised API/dispatch entry and edge
  inputs (0, negative, omitted, bogus, throwing handler); spec/enum
  values looked up independently of the code claiming them; grep
  for silent drops (`??`, warning-path exemptions); grep
  `.github/workflows/` for every new/changed check and generated
  `--check` across all files the issue names; open every cited
  file:line and re-do evidence arithmetic; mutation each new gate
  once (break it, watch red, restore). (3) Open the demo/check
  page as a visitor — no query params, default API, no
  `sample()`/unlock first; if it cannot be opened headlessly, say
  so explicitly. (4) Twin/silent-success sweep: `packages/` real
  implementation, generated `--check` clean, no swallowed errors.
  (5) Research optimality — web search for spec/prior art/algorithm,
  docs/ADRs/closed issues in the clone, a subagent second read on
  large surfaces — state one plausible alternative the worker did
  not take and why it was/was not better (benchmark if measurable);
  blocking only if it changes behaviour, cost, or correctness,
  otherwise an advisory `Optimality:` line. `Approved:` only when
  all six pass on that head; `blocked` names unmet items with
  file:line.
- If a Muse HOLD overturns an `Approved:`, supersede with a
  `blocked` verdict re-verified line-by-line and a
  `Reviewer self-check: missed by pass <n> — <what>` line.
- Find what CI can't. For each PR: (1) does it use the engine, or
  twin it? (2) does the acceptance check exercise the visible
  behaviour, or poke internal state until it passes? (3) were
  goldens/contracts changed to match new output — if so, demand
  before/after evidence.
- Run the demo the way a user would, no query params, no sampling
  first. "Approved" means you'd bet Brady opening it sees the thing
  the issue asked for.

## Wiring (notifications)

- `scripts/github-watch-monitor.py` — deterministic signature of
  Brady comments + unread `bradylangdale-agent` notifications
  (`notif:<id>:<reason>:<type>`). Unchanged ticks skip all three agents.
- `scripts/github-watch.py` — stateful new-comment list, injected
  into each agent's prompt as context.
- PM is `attach_to_session` — its questions land in this chat.
- `scripts/github-watch.py` / monitor run under whichever `gh`
  account is active — keep `bradylangdale-agent` as the last switch.
- `.github/workflows/ping.yml` — instant 👀 reaction on Brady's
  comment via the `CANDELA_AGENT_TOKEN` secret (ping.yml falls back to the legacy `LUMEN_AGENT_TOKEN` until Brady adds the new secret, #266), before any agent
  wakes.

## Guardrails

- Author never reviews; reviewer never approves; worker never
  merges without `PM approved:` review by `bradylangdale` (PM only)
  or Brady `APPROVED` when PM was unsure, + green CI + green render
  job (`integration` in `ci.yml`, plus `visual-gate` for visual
  changes); PM never edits
  code or merges, and approves only after a reviewer `Approved:`.
- One card In Progress per agent, one PR at a time.
- If CI fails, the worker fixes the same branch — no second PR.
- Coding standards: [`docs/CODING-STANDARDS.md`](docs/CODING-STANDARDS.md).
