# Selective upstream sync ledger — 2026-11-16

> **Status:** selectively merged into local live main for Pi 1.5.2. This remains a fork-specific sync, NOT full upstream feature parity. TAKE = applied, ADAPT = requires an intentional fork port, SKIP = excluded by fork policy, and DEFER = unverified candidate. Non-TAKE subject/path classifications are preliminary.

## Provenance and protection

- Fork: /Users/rhinesharar/pi-subagents; original baseline 88a0dbd0. The three pre-existing main edits were validated and committed independently as 0591e431 before merging. No reset or stash was needed.
- Isolated worktree: `/Users/rhinesharar/pi-subagents-upstream-v088-sync`; validated branch `merge/upstream-v0.88.1-20261116-validated`. Backup ref `backup/pre-upstream-v0.88.1-20261116` points to pre-sync main.
- Upstream: `nicobailon/pi-subagents` at `2d26a065` (v0.88.1 is the newest reachable tag). New review window `2ac33ce1..2d26a065` spans **243 non-merge commits**; no upstream history merged or rebased.
- Older v0.78 review still matters: `docs/upstream-sync-2026-10-15.md` recorded **105 ADAPT** items that were not automatically integrated. This ledger **does not waive or silently close** those items.
- `git fetch --tags` hit numerous historical tag collisions; subsequent fetches used `--no-tags`. Never force-retag upstream/fork tags as a sync shortcut.
- Policy: `VISION.md`, `FORK.md`, and `docs/fork-decisions.md`. Keep exactly 9 model tool fields, 6 model-callable actions, 11 workflow-child fields; never restore activation or background-wait tool, fork context, per-call provider knobs, or unrequested surface growth.

## Current decisions

Counts from provisional inventory: **TAKE 3**, **ADAPT 95**, **SKIP 36**, **DEFER 109** (total 243). Do not read these as a claim that all unported commits have been validated. Each applied commit uses `git cherry-pick -x`; conflicts were aborted, not guessed through.

### Accepted commits (reviewed/tested)

- Upstream a37a2885 -> 56189f88: linear-time MCP selector normalization.
- Upstream 4804d2a7 -> 791a92d5: reject cyclic structured-output schema; fork-specific test assertion adapted.
- Upstream b9b404b8 -> 21375348: identify dirty checkout/files in worktree refusal.
- f4d7e921: Pi 1.5.2 API/runtime/dependency compatibility; includes undici 8.12.4, host peer aliases, theme fallback, tested native runtime gate.
- ca748a07: test an actual injected shim rather than assuming the installed SDK is an unverified shim.

### Compatibility implementation

- Install-time development SDK has moved from Pi 0.87.0 to `@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, and `pi-tui` **1.5.2**, matching the observed `pi --version` = 1.5.2.
- `undici` updated from 8.10.2 to **8.12.4** with regenerated lockfile, adapting upstream security-fix commit `74f59095` without clobbering the fork lockfile.
- Current extension uses Pi 1.5 typed `registerEntryRenderer`, guarded at runtime for hosts without that method; child steering/follow-up discards the new queued-input disposition to preserve the local `Promise<void>` contract and evidence invalidation behavior.
- Runtime host-peer alias work for Pi 1.x was present as **uncommitted work on the original main checkout**. Its exact diff was copied (without modifying main) into this isolated integration branch and adapted for the 1.5.2 host; skip optional pi-agent-core/node when absent, and test chord-less hosts with version 1.5.2.

### Priority continuation

1. **Project trust**: `2cab20f8` plus older unmerged `b2718fb8` / `30a13205` / `005a380e`: propagate the host's trust decision through project settings, agents, package probes, and cache keys. The upstream hunk alone failed both compile and discovery tests.
2. **Runner lifecycle/result evidence**: `d109e3cb`, `05f5b01f`, `0e428e98`, old `86e25e17` + `59ce1b2b` together; guard against premature terminal repair and tool transcript loss.
3. **Host dependency discovery and Windows runners**: `3c33482b`, `21ece8f3`, `bd079020`. Current fork has different SDK-discovery/warning/worker structures; do not resurrect removed files.
4. **Model/MCP correctness**: `5c9d743e`, `e6a2d616` with scoped provider, session trust, and external MCP checks.
5. **Resource safety**: `05d9ef4e`, `de6957be`, `c5da5178`; adapt to retained timers/artifact paths and fail-closed config.
6. **New workflows, placement and TUI**: keep behind explicit design/benchmark review. Avoid new public fields, duplicate modes, or hot-path overhead by default.

## Per-commit decisions for new upstream window

| Upstream | Decision | Subject | Rationale/status |
|---|---|---|---|
| `8243b2be` | DEFER | test: release the stale npm lookup explicitly in the advertisement barrier test (#2907) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `7f0a69f0` | DEFER | fix(mcp): wait for selected connections before prompting children (#2904) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `475600bc` | DEFER | fix: stop re-processing acknowledged mission results on every result scan (#2908) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `99db107b` | ADAPT | feat: report each step's agent in the RPC async-status snapshot (#2912) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `c3420699` | ADAPT | fix: keep a provider's stop text in child errors and drop the fan-out line from workflow child failures (#2913) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `63ff2855` | ADAPT | feat: name running background workflow children and their run ids from launch (#2914) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `408309f9` | DEFER | fix: restore subagent after the extension unloads mid-session (#2915) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `5b016b8a` | ADAPT | fix: keep a runtime-replaced workflow's running async children visible as running (#2917) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `9e86caf0` | DEFER | fix: restore the tools an update removed when a continued session starts in a new process (#2918) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `77978faf` | ADAPT | feat: let a successor session reuse a runtime-replaced workflow through options.reuseFrom (#2919) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `f8ada813` | ADAPT | feat: give a session the async runs of the session it replaced in the same process (#2920) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `a938bf67` | DEFER | fix: keep custom wakes out of watchdog user scope (#2928) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `7fa624b4` | ADAPT | fix: exclude view-only slash reports from model context (#2927) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `d52052a3` | SKIP | fix: let a child's bg_wait yield to its descendants' supervisor requests (#2929) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `1732f8ef` | ADAPT | fix: name a background run's session directory by its run id so nested resume accepts it (#2931) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `fd9f2cb1` | DEFER | test: keep the supervisor ask deadline test from expiring its own asks on slow runners (#2933) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `7c15fbe8` | ADAPT | fix: let a coordinator resume forked children and runs an earlier resume started (#2934) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `b2dbed0b` | ADAPT | feat: report the child's actual provider and model in inspect replies (#2930) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `1e272e94` | SKIP | chore(release): v0.79.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `9cf0c86f` | DEFER | docs: clarify runs.run ok semantics and cleanup of workflow-child worktrees (#2939) | Documentation/skill update depends on which behavior is actually ported. |
| `4f38ed55` | DEFER | docs: describe how a workflow child's status binds to its workflow (#2942) | Documentation/skill update depends on which behavior is actually ported. |
| `fe792996` | DEFER | fix(tui): show each async workflow child's model on its lane (#2941) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `15bb53ff` | DEFER | fix: keep a settled child's outcome when reconciling a dead workflow owner (#2940) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `01356b45` | ADAPT | feat: declare subagent_supervisor only in sessions that delegate or get a child request (#2945) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `6605e4ee` | SKIP | feat: declare bg_wait only with subagent or background-work providers (#2946) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `2323ddf2` | DEFER | fix: name the real redirect target in attention notices (#2944) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `1008e599` | DEFER | docs: list every kept terminal state in the #2938 changelog entry (#2948) | Documentation/skill update depends on which behavior is actually ported. |
| `77948d37` | DEFER | fix: skip the upgrade notice when its state cannot be written (#2950) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `217c8dff` | DEFER | test: keep the macOS test temp root short enough for Unix sockets (#2952) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `3c33482b` | ADAPT | fix: discover host-relative Pi SDK while preserving diagnostics (#2947) | Attempted; host-relative SDK discovery collides with fork child-launch and session seams; requires tested adaptation. |
| `f760f8ec` | DEFER | refactor: trim unreleased SDK discovery and workflow model code and tests (#2953) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `95683a44` | SKIP | chore(release): v0.79.1 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `42245b8b` | DEFER | fix: keep the operator's APPEND_SYSTEM.md out of replace-mode children (#2961) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `02729889` | DEFER | fix: release the steering recovery claim when the pause is not confirmed (#2956) (#2970) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `95f4fafe` | DEFER | fix: accept multi-kilobyte parent tool-call ids in workflows (#2962) (#2971) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `2826771e` | DEFER | fix: name a terminal async run's state and resume path when steering fails (#2955) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `4e0de599` | DEFER | fix: re-assert the eager tool set when compaction drops the activation declaration (#2963) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `a1461e00` | DEFER | test: start the root test process without inherited Pi runtime env (#2973) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `4cfa0eea` | ADAPT | fix: release capacity slots held by relaunched workflows with reused children (#2972) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `7158817d` | DEFER | test: make macOS-sensitive unit tests independent of Node version and boot time (#2965, #2966) (#2974) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `18952902` | ADAPT | fix: keep a completion notice whose wake Pi never started across a restart (#2968) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `de7ae38c` | DEFER | fix: keep the remote operator's APPEND_SYSTEM.md out of pane-native children (#2969) (#2975) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `7927cf21` | SKIP | chore(release): v0.79.2 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `28c6a0ea` | DEFER | fix: keep Pi running when git cannot be spawned for the watchdog diff baseline (#2978) (#2986) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `770a5428` | ADAPT | feat: add enableSlashCommands to turn off pi-subagents slash commands (#2977) (#2989) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `83974de9` | ADAPT | build: stop shipping unusable source maps in the npm package (#2980) (#2988) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `8225f320` | DEFER | fix: keep composite tool ids for custom providers on the Codex Responses wire (#2981) (#2987) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `620894fc` | ADAPT | feat(tui): show running round elapsed on the folded widget count line (#2979) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `855fc7af` | ADAPT | feat(workflows): accept per-child cwd and model in parallel, tasks and chain (#2985) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `77cd4f79` | DEFER | fix(tui): stop telling users to configure a bound expand key (#2983) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `d48d5809` | SKIP | docs(changelog): merge duplicate Unreleased subsections | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `ceb721a9` | ADAPT | feat!: require Pi 1.2.0 and wake an idle parent with the subagent notice itself (#2990) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `80f8f79d` | SKIP | chore(release): v0.80.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `8eb1190b` | DEFER | fix: bound startup directory retries before the temp-dir fallback (#3000) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `8e29aa2d` | DEFER | fix: ignore YAML comments in agent frontmatter lists (#3001) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `bc795300` | ADAPT | fix(delegation): expose provider errors and retry state (#2999) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `1579f9f2` | ADAPT | feat(fleet): add inspector mouse selection and output scrolling (#2992) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `03113a4d` | ADAPT | fix: mark subagent notices as automated in parent model context (#3002) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `36f06869` | DEFER | test(fleet): freeze the clock in whole-frame pointer tests (#3004) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `e58fd6b6` | ADAPT | feat: give a structured child one follow-up turn to call structured_output (#3003) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `07fe5a70` | DEFER | fix: keep workflow identity in a stale-repaired child result (#3008) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `a9e2eec6` | DEFER | fix: point rejected per-child controls at the subagent call (#3010) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `5b57c8a5` | ADAPT | perf: bundle the extension entry and subpath exports (#3006) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `1bc94136` | SKIP | chore(release): v0.81.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `06bb018a` | DEFER | fix: skip settings package entries that name a single extension file (#3011) (#3013) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `34e1651d` | DEFER | fix: match required child extensions by file identity (#3012) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `4f493e79` | DEFER | refactor: separate pane-native placement from the Herdr pane host (#3014) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `3ce6185a` | DEFER | fix: read active tools from the Pi API in the placement bridge (#3015) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `1a80e24e` | ADAPT | feat: run placed Pi children in Rex panes on this machine (#3016) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `07e95285` | ADAPT | feat: run placed Pi children in Rex panes on another Mac over SSH (#3024) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `96751fc4` | ADAPT | fix: keep subagent work recoverable after Pi exits (#3025) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `bf672517` | ADAPT | feat: continue interrupted workflows when their session reopens (#3030) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `f9b49c69` | ADAPT | fix: report a background run's result after the Pi that launched it exits (#3032) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `b09eb5e8` | ADAPT | fix: avoid blocking on FIFO agent memory files (#3027) | FIFO/blocking-file protection must be scoped to retained discovery paths. |
| `c63fb81f` | DEFER | fix: reject Pi tool modifier entries in child tools lists (#3029) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `8503947f` | SKIP | fix: tell bg_wait callers how to keep waiting through watchdog attention (#3034) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `34518074` | ADAPT | feat: show each child's task on FleetView roster rows (#3035) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `54909408` | DEFER | fix(deps): update undici to 8.12.3 for GHSA-xjj6-f33q-929c (#3033) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `c214d8c4` | DEFER | fix: unquote quoted names in agent tool and extension lists (#3017) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `9d72792a` | ADAPT | fix: fail fast on supervisor asks behind blocking workflows (#3028) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `4cce6ebf` | DEFER | fix: bound repeated diagnostics for corrupt persisted records (#3037) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `4751df61` | ADAPT | refactor: remove duplicate and dead code from the unreleased changes (#3038) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `d85cc770` | SKIP | chore(release): v0.82.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `4f2a9892` | DEFER | fix: skip corrupt recent-terminal statuses instead of aborting run listing (#3042) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `84d65071` | DEFER | docs(skill): cut the pi-subagents skill from ~10.6k to ~3k tokens per use (#3044) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `2847c782` | DEFER | fix: tell agents why a reply workflow block went missing (#3045) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `35d45d98` | SKIP | chore(release): v0.82.1 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `43dfa67d` | ADAPT | fix: accept workflow script text in options.script when the reply block is lost (#3056) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `7a94c029` | DEFER | fix: show tool-call input in child transcripts (#3059) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `f45abdb9` | ADAPT | fix: keep Pi's system messages in place when marking subagent notices (#3061) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `bb01ceea` | DEFER | fix: convert stringified scalars in subagent options to their declared types (#3060) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `61946c1e` | DEFER | fix: settle a child that ends on a terminal agent_end (#3052) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `ed467e1e` | ADAPT | fix: avoid Bun warm-cache crashes in workflow workers (#3055) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `7fe94c3f` | DEFER | fix: pass extensionBindings to foreground children (#3049) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `f389a361` | ADAPT | fix: show the disabled-feature notice on every guide topic (#3062) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `abf3b394` | DEFER | fix: reject unknown agentOverrides fields and unknown thinking levels (#3064) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `41d53672` | DEFER | fix: keep Pi's system messages in place when a child strips subagent history (#3065) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `7a1fa2ce` | DEFER | fix: launch fresh children placed on a machine (#3066) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `b4082e02` | DEFER | docs: add highlights for the unreleased fixes | Documentation/skill update depends on which behavior is actually ported. |
| `a3c3f534` | DEFER | Fix undici vulnerabilities (#3067) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `cb07b111` | DEFER | docs: add prompt-cache stability to VISION | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `a51ecd87` | ADAPT | feat: emit subagent:jobs-changed so hosts can refresh without polling (#3070) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `aac696d6` | SKIP | fix: let bg_wait and auto-drain see background work keyed by the Pi session id (#3072) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `23dac2c2` | ADAPT | refactor: remove slop from the unreleased changes (#3073) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `8b3d1941` | DEFER | fix: reject unknown thinking levels when managing agents (#3074) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `b19664af` | DEFER | fix: settle a foreground child that ends on a terminal agent_end (#3075) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `978913ff` | ADAPT | fix: stop Bun crashing when a workflow worker is garbage-collected (#3076) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `bf40e8bb` | DEFER | fix: keep an explicit thinking: off in agent files (#3077) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `3a63e0ad` | SKIP | chore(release): v0.83.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `d9c5ca29` | DEFER | docs: explain the prompt-cache fix in plain terms in the 0.83.0 changelog | Documentation/skill update depends on which behavior is actually ported. |
| `348eee58` | DEFER | docs: show how to turn off the bundled prompts, skills and agents (#3090) | Documentation/skill update depends on which behavior is actually ported. |
| `7cade17c` | DEFER | fix: keep exactly-empty lines inside nested frontmatter block values (#3089) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `9a9793e7` | ADAPT | fix: name the (key, params) form when runs.run gets an object (#3091) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `b17d1fad` | ADAPT | fix: refuse to resume a worktree child while its runner is finalizing (#3092) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `a03b55da` | ADAPT | fix: require an id for interrupt and name unknown ids (#3093) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `00d18950` | ADAPT | fix: look up capability ceilings by the Pi session id (#3094) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `187da1bd` | ADAPT | fix: keep a mission waiting when its run has no accepted evidence (#3078) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `2cab20f8` | ADAPT | fix: honor project trust before ancestor discovery probes (#3080) | Attempted; rejects untrusted ancestor probes, but fork does not define projectTrusted. Rolled back: must first port trust context end-to-end. |
| `6f4af02c` | SKIP | refactor: deslop the unreleased changes (#3095) | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `707c6fd0` | DEFER | fix: truncate lane board text at UTF-8 character boundaries (#3097) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `3e6fa0cb` | DEFER | docs: cite #3097 in the lane-board truncation changelog entry | Documentation/skill update depends on which behavior is actually ported. |
| `31208242` | SKIP | chore(release): v0.83.1 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `9295b1f8` | DEFER | fix(retention): expire the resumable skip after a retention window (#3099) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `b2267e07` | ADAPT | fix: explain a background child that lost a parent's provider override (#3102) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `125ba5d7` | ADAPT | fix(workflows): build the workflow script API inside the script context | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `dea11152` | DEFER | test(workflows): check that runtime frames stay hidden from script callbacks | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `90b66cd8` | DEFER | fix(workflows): lock Error.prepareStackTrace in workflow script contexts | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `1f9e47b9` | DEFER | fix(workflows): lock the worker realm before running workflow scripts | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `62941b02` | DEFER | test(workflows): cover engine-raised errors in workflow scripts | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `0af3dddb` | SKIP | docs(changelog): add security entry for workflow scripts | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `0398b9e8` | SKIP | chore(release): v0.84.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `eb39ffe5` | DEFER | fix: count RPC-spawned children in the cost RPC (#3107) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `a04617fa` | ADAPT | feat: isolate Node workflow scripts in a permission-restricted process (#3104) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `621c7363` | ADAPT | fix: scan mutating git command lines in linear time (#3110) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `9733460a` | DEFER | ci: declare read-only workflow permissions (#3111) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `a37a2885` | TAKE | fix: trim trailing slashes from mcp selectors in linear time (#3112) | Applied as 56189f88: Linear-time trailing-slash normalization for MCP selectors. |
| `0098ab77` | ADAPT | fix: avoid repeated suffix scans in the recovery file-command pattern (#3113) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `93b6ac3b` | ADAPT | perf: avoid duplicate fingerprints for warm chain discovery (#3115) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `2024a3e8` | DEFER | fix: keep the SSH socket forwarder alive on hosts that drop -N sessions (#3131) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `dfc5ea4d` | ADAPT | fix: scan dash-separated live actions in linear time (#3122) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `a6c36a28` | DEFER | fix: layer project overrides over user overrides for builtin agents (#3129) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `dee3ecd7` | DEFER | fix: retry a Herdr prompt refused before the agent name registers (#3132) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `25b3772e` | ADAPT | fix: tell placed children to return their output instead of writing a parent path (#3133) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `d5288836` | ADAPT | fix: give a reopened session its async runs back from its fork (#3128) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `4395ceb1` | DEFER | fix: skip the local cwd check for children placed on a remote machine (#3130) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `12b1db87` | ADAPT | fix: cancel obsolete npm discovery on session replacement (#3117) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `97655841` | ADAPT | fix: clearer workflow script errors for missing keys, script paths and missing blocks (#3136) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `b9f3b300` | DEFER | fix: keep the active and newest workflow rows visible in the async widget (#3134) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `b41377de` | DEFER | fix: say how a supervisor request ended when a reply arrives too late (#3135) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `e9a31b3e` | ADAPT | fix: resume keeps an agent's launcher and refuses a status that names another run (#3137) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `8520aeb7` | ADAPT | feat: offer each workflow child start to permission extensions as a subagent_launch tool call (#3143) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `475e543b` | DEFER | fix: signal a pre-proceed launcher runner only inside the launcher's process tree (#3148) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `3d892c01` | ADAPT | fix: resume and auto-resume only from relaunch records outside the run directory (#3150) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `343ba73a` | DEFER | fix: release a foreground child's session resources in the host's registry (#3141) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `c1457a94` | DEFER | fix(claude-code): absorb oversized tool results instead of failing the run (#3138) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `f0606212` | ADAPT | fix: trace a reused workflow key once instead of on every re-delivery (#3151) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `b59d7879` | DEFER | fix: check structured_output's raw value against the schema before Pi converts it (#3152) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `580e584f` | DEFER | fix: stop an external CLI and clean up when its status cannot be saved (#3153) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `b6771b1b` | ADAPT | fix: mark model pins the active registry cannot resolve in capabilities and models (#3154) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `240b9d23` | DEFER | fix: skip non-mandatory required child extensions for placed children (#3155) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `3811841f` | ADAPT | feat: offer a workflow child's host commands and output path in subagent_launch (#3160) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `b9e269e0` | DEFER | fix: make the Herdr title suffix always the active subagent count (#3157) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `dc89a5e7` | DEFER | fix: register watchdog_diff for placed children and keep bridge errors from crashing the child (#3161) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `72c0d39c` | DEFER | fix: recreate the supervisor channel before a placed child's relay writes to it (#3162) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `c5da5178` | ADAPT | fix(config): reject an invalid globalConcurrencyLimit at load (#3172) | Attempted; fail-closed global concurrency validation conflicts in docs; port source and tests without restoring upstream configuration knobs. |
| `6d4acdf4` | ADAPT | fix: show slow result-scan and reload notices as a TUI warning (#3173) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `e39d3caa` | ADAPT | fix: keep filesystem errors in three parent timers from exiting Pi (#3174) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `38560ca9` | SKIP | feat(wait): let waitTool.name rename the bg_wait tool (#3175) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `b193744c` | ADAPT | feat(subagent): let a call require a runner launcher and agent digest (#3176) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `9ab45a1e` | DEFER | test: let the Promise.race steer tests wait for the launch they steer (#3177) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `31223501` | DEFER | fix: keep the supervisor poll alive when a temp scan fails (#3168) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `7c7faf6d` | ADAPT | feat(session-switch): ask before a switch hands background work to the new session (#3170) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `0cfc8ff1` | DEFER | fix(result-watcher): show remaining watcher diagnostics as TUI warnings, not raw console output (#3179) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `f639355a` | SKIP | refactor: deslop the changes since v0.84.0 (#3185) | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `a4bb253b` | ADAPT | fix(schedules): a paused interval record with no next run is valid, and an unreadable record reports once (#3184) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `2501791a` | DEFER | refactor: move fleet transcript parsing out of the TUI layer (#3182) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `c7085b9c` | ADAPT | perf: stop mutation evidence from stalling the event loop on large repos (#3186) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `a64e5ff8` | SKIP | chore(comments): remove comments that only restate the code (#3188) | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `78fc90de` | DEFER | test: stop the parallel timeout test from depending on child startup speed (#3189) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `b6647222` | SKIP | chore(release): v0.85.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `4804d2a7` | TAKE | fix(structured-output): reject a cyclic $ref outputSchema instead of throwing RangeError (#3190) (#3193) | Applied as 791a92d5: Fail closed on a cyclic/deep structured-output schema. |
| `10b9e3d0` | ADAPT | fix(tool-description): leave disabled features out of custom description placeholders (#3194) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `119c5b51` | DEFER | fix(acceptance): parse typed gate stdout before redacting env secrets (#3195) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `779f6ee2` | ADAPT | feat(tui): show a running child's full task in the expanded widget (#3196) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `95a9a536` | SKIP | chore(comments): drop doc comments that restate the code (#3197) | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `b5631922` | SKIP | fix(tool-activation): restore tools an unload left off before a compaction checkpoint (#3198) (#3200) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `3caee851` | ADAPT | fix(external-cli): record where safety values come from and let wrappers declare theirs (#3199) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `fd6d45b3` | SKIP | chore(release): v0.86.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `04bd849f` | DEFER | fix(mcp): resolve mcp: selectors for servers with directTools "search" or ${NAME:-default} (#3201) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `c65c1fc9` | DEFER | fix(workflows): field-aware recovery advice for unsupported parallel task fields (#3207) (#3208) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `7ec2765b` | ADAPT | fix(child-sessions): scope session_shutdown disposal to that session's children (#3204) | Session-specific disposal affects extension lifecycle; requires host-level shutdown tests. |
| `5c9d743e` | ADAPT | fix(models): never resolve a provider/id model under another provider (#3203) (#3211) | Provider-qualified model selection spans fork model policy; must preserve operator config and fail-closed routing. |
| `7f9c0af5` | ADAPT | fix: a background wait notice no longer wakes the wrong Pi window (#3205) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `014b8b6e` | ADAPT | fix(workflows): validate catches a runs.lanes lane that starts by resuming a run (#3210) (#3212) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `e829a054` | ADAPT | feat(agents): add subagents.defaultInheritGlobalContext opt-in (#3206) (#3209) | Feature/performance change requires scope, hot-path, and cost evaluation before adoption. |
| `b86ebd38` | ADAPT | feat(workflows): drain an async workflow: start no new children, let started ones finish (#3202) (#3213) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `75fad2b1` | SKIP | refactor: deslop the unreleased changes since v0.86.0 (#3214) | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `5c7abb78` | SKIP | refactor: trim comments that restate code and two wrapper branches (#3215) | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `b6a28959` | DEFER | docs(skill): delete delegation scratch written outside run artifacts (#3216) | Documentation/skill update depends on which behavior is actually ported. |
| `ff656aa5` | DEFER | docs: clarify delegation recovery in recorded sessions (#3218) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `de6957be` | ADAPT | fix: clean old artifacts in nested folders (#3217) (#3219) | Attempted; nested artifact cleanup conflicts in foreground and config seams; keep isolated. |
| `e01871ce` | DEFER | fix: fail background launches early when pi-schema is missing (#3220) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `58aba446` | SKIP | refactor: deslop the unreleased changes since v0.86.0 (#3221) | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `52e68e9e` | SKIP | chore(release): v0.87.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `3ff4f755` | SKIP | fix: give forked subagents the project instructions of their own folder (#3224) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `4c07f625` | DEFER | docs(skill): delete a forked child's session copy once it won't be resumed (#3231) | Documentation/skill update depends on which behavior is actually ported. |
| `9ee5f293` | DEFER | test: match the writer budget rule without its dropped preamble (#3236) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `d83eb683` | DEFER | fix(watchdog): send the parent session id with Watchdog and Prompt Audit model requests (#3233) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `78ddb5ad` | ADAPT | fix: keep a headless parent waiting as long as config timeoutMs allows a run (#3234) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `bfa91e2b` | ADAPT | fix(agents): cap { action: "list" } at 30 agents and add a search filter (#3235) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `bd079020` | ADAPT | fix(workflows): start workflow scripts when the host leaves execArgv in the child's argv (#3222) | Attempted; patch modifies a workflow-script-worker.ts deleted by fork. Do not resurrect the old worker. |
| `037d9922` | SKIP | fix: delete forked children's session copies once they go unused for cleanupDays (#3237) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `96cc89ac` | ADAPT | Show child-reported progress in the widget (#3230) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `0f2d3e43` | DEFER | ci: cache the checksum-pinned official Pi release archive (#3239) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `e6a2d616` | ADAPT | fix: skip disabled MCP servers in child tool selection (#3238) | Attempted; MCP disabled-server semantics touch fork-owned discovery and docs; inspect config trust first. |
| `1b7e0565` | SKIP | fix(activation): re-decide auto tool activation after a model switch before the first request (#3241) | Touches an intentionally removed activation, bg_wait, or fork-context capability; do not restore by default. |
| `21ece8f3` | ADAPT | fix: finish async retention cleanup when PowerShell cannot start (#3243) | Applied once then removed from validated branch: assumes reportSessionWarning unavailable here; requires adapting the warning channel. |
| `74f59095` | ADAPT | fix(deps): bump undici to 8.12.4 (#3244) | Lockfile conflicted; security dependency update is reproduced locally with npm undici@8.12.4 (adaptation, not raw pick). |
| `d5b17e3f` | ADAPT | fix: close guidance after terminal acceptance reports (#3227) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `81858385` | SKIP | docs(changelog): credit #3241 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `df570d99` | DEFER | fix: fail child runs whose final response hit the output token limit (#3245) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `5bac515c` | DEFER | fix: pause run timeouts while a child waits on its supervisor (#3246) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `05d9ef4e` | ADAPT | fix: measure paused run timeouts with a monotonic clock (#3248) | Attempted; upstream supervisor-wait-timer.ts is deleted by fork. Adapt to currently retained timing implementation only. |
| `d0eda368` | SKIP | refactor: deslop unreleased changes since v0.87.0 (#3251) | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `c99503ae` | SKIP | chore(release): v0.88.0 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `3b240b94` | ADAPT | fix(compaction): resume only a parent that manual compaction cut off (#3253) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `7e2794ef` | ADAPT | fix: a task a tool_call handler sets on subagent_launch reaches the workflow child (#3255) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `10f0d14c` | DEFER | fix: preserve ambient MCP tools in detached children (#3259) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `9e0aacfe` | DEFER | fix: children whose required extension registers an MCP server start and can select it (#3260) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `d109e3cb` | ADAPT | fix: keep a live runner's status between its result and final status writes (#3261) | Attempted; stale-run reconciler conflicts; reconcile live-PID evidence policy before port. |
| `6007141e` | DEFER | fix(fleet): don't cover a dialog that opens while the inspector is up (#3262) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `83cf25f8` | SKIP | chore(release): v0.88.1 | Release, generated changelog, or broad cleanup is not a standalone fork change. |
| `2adb67ce` | DEFER | test: give the paused-deadline tool-timeout test room for CI boot time (#3267) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `d9701e3a` | DEFER | fix: give placed Pi children the acceptance instructions (#3268) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `65f8bfbc` | DEFER | fix: forward a placed child's tool calls to the parent (#3269) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `91aa7f9f` | DEFER | fix: keep a placed child's bridge alive through slow starts and a second load (#3270) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `bd29dd5e` | DEFER | fix: refuse outputSchema on a placed Pi child before its pane opens (#3271) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `113d7c47` | DEFER | fix: keep a placed child's large messages under the bridge frame cap (#3272) | Unported: assess behavior, dependencies and focused regression evidence before selecting. |
| `92e24fea` | ADAPT | feat: run machine 'local' in the Herdr or Rex session this Pi runs in (#3273) | Fork-owned public or lifecycle seam; inspect and adapt without widening 9/6/11 contracts. |
| `b9b404b8` | TAKE | fix: name the checkout and its changed files when worktree isolation refuses a dirty tree (#3277) | Applied as 21375348: Explain dirty checkout and changed files at worktree admission. |
| `05f5b01f` | ADAPT | fix: keep a worktree branch whose commits are on no other ref (#3279) | Orphan worktree branch survival is important but spans cleanup, run status, notifications, and types; coordination needed. |
| `0e428e98` | ADAPT | fix: never leave an error or an earlier run's report in a failed workflow's output file (#3278) | Failed workflow output durability touches fork-owned executor; requires acceptance/result RPC checks. |
| `2d26a065` | SKIP | refactor: deslop the unreleased placement, worktree, and workflow-output changes (#3280) | Release, generated changelog, or broad cleanup is not a standalone fork change. |

## Validation and promotion

- Local baseline typecheck passed with Pi 0.87.0. After upgrading development SDK packages to Pi 1.5.2, typecheck passed with explicit renderer and queued-input compatibility adjustments.
- Native Pi 1.5.2 SDK positive proof (shim guard, no-tool prompt, output limit, isolated session, exact model selection) passed; the verified host-version list now includes 1.5.2 without broadening the gate.
- First full unit pass revealed seven SDK-compatibility failures out of 3,955 cases: legacy SDK manifest assertion, optional pi-agent-core/node test expectation, headless transcript code highlighting, and four native runtime allowlist/probe assumptions. Focused post-fix rerun passed; full final suites and package build are tracked below.
- **Full unit tests passed:** 3,955 cases; 3,940 passed, 0 failed, 15 skipped (log: /tmp/pi-subagents-v088-unit-final.log).
- **Full integration tests passed:** 1,086 cases; 1,078 passed, 0 failed, 8 skipped after adapting a shim-specific test to use an injected shim (log: /tmp/pi-subagents-v088-integration-final2.log).
- **Typecheck and scoped package build passed** with Pi SDK v1.5.2. Git whitespace check passed. A separate lint command is not configured in package.json.
- During integration, mocked runners logged non-fatal deps.pi.sendMessage is not a function notices in certain workflow fixture paths despite passing assertions. Preserve as a test-fixture hygiene follow-up rather than interpreting those notices as production failures.
- **Clean-install reproducibility passed:** npm ci --no-audit --no-fund regenerated node_modules from the committed lockfile, then npm run typecheck passed again; installed SDK packages were all 1.5.2 and undici was 8.12.4.
- Earlier checkpoint: main was not yet promoted and still contained three uncommitted edits. Those edits were separately committed as 0591e431, and the validated branch was merged in commit 08545db8. No force reset, stash, rebase, push or Pi settings rewrite occurred.
- Promotion is complete locally: the live Pi package entry ../../pi-subagents from ~/.pi/agent/settings.json resolves to /Users/rhinesharar/pi-subagents, the merged main checkout. Confirmed independently by pi list.
- The reconciled main passed clean npm ci, typecheck, 141 targeted tests, 3940/3955 unit tests (15 skipped), 1078/1086 integration tests (8 skipped), and the scoped package build. Main was clean after merging.

## Local main promotion and live Pi sync (2026-11-16)

- Finished pre-existing Pi 1.x host-peer alias work on main as 0591e431, after focused tests and TypeScript.
- Merged the validated selective upstream v0.88.1 branch onto main as 08545db8. Kept the Pi 1.5.2 chord-less host regression case during the only merge conflict.
- Installed the merged lockfile in the live main checkout using npm ci --no-audit --no-fund. Pi coding-agent, AI, agent-core and TUI development SDK packages all resolve to 1.5.2; undici resolves to 8.12.4.
- Confirmed Pi CLI 1.5.2 and pi list resolves ../../pi-subagents to /Users/rhinesharar/pi-subagents. The local package manifest exposes ./index.ts as the extension. Existing live settings were correct; no rewrite or duplicate package install was needed. Newly launched Pi sessions load the updated checkout.
- On merged main, typecheck passed, 141 targeted tests passed, 3,940 unit tests passed (0 failed, 15 skipped), 1,078 integration tests passed (0 failed, 8 skipped), and npm run build:pkg passed.
- Some integration mocks log nonfatal deps.pi.sendMessage is not a function notices; preserve this as a test-fixture follow-up, not as a production claim.
- Local main promotion does NOT advance the last fully synced upstream marker. The earlier 105 ADAPT items and this review 95 ADAPT plus 109 DEFER are still pending. Existing worktrees and remote origin were not modified.
