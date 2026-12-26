# Models

> **Runtime inventory first:** Every valid `subagent({action:"guide", topic:...})` call includes the current session/cwd agent inventory, configured tools, primary models and fallbacks. Use that inventory, not role names or model IDs in examples, to select a child. Disabled or missing roles cannot be launched. Delegate external research only to researcher. Split local discovery (scout) from independent artifact checks (reviewer) and implementation (worker). Configured model routes are not the full Pi model registry. No separate agents-guide call is needed while the inventory is current.


How subagents pick models, and how to change that.

Builtin agents inherit your current Pi default model. This keeps new installs from depending on a provider you may not have configured. From there, models resolve from agent definitions plus operator config:

- `subagents.defaultModel` — a default for every subagent that does not set its own model.
- `subagents.defaultProvider` — a provider preference for bare model ids when multiple providers expose the same id.
- `subagents.agentOverrides.<name>.model` — pin one role.
- `subagents.agentOverrides.<name>.defaultProvider` — choose or clear the provider preference for one role.
- `subagents.agentOverrides.<name>.openai-account` — explicitly select a named Pi OpenAI account for that role's native OpenAI models.

Precedence, strongest first: `agentOverrides.<name>.model` → agent frontmatter `model` → `subagents.defaultModel` → the parent session model. A provider preference does not replace this order; it only resolves bare model ids when the active registry has more than one match. Fully qualified `provider/model` strings still win exactly.

There are no per-call model or thinking parameters on the `subagent` tool. One launch walks an ordered candidate list: the resolved primary model plus the agent's configured `fallbackModels`. The walk is stateless (every launch starts at candidate zero) and bounded: up to 3 attempts per candidate with ~500ms then ~1500ms backoff, advancing on retryable startup/availability failures (rate limits, quota/billing, auth, network, overload, 5xx). Once the child has run tools, the outcome is terminal and never retried on another model.

### Named OpenAI account per role

Create the profile with Pi's `/accounts`, then sign into its provider on **each machine** where the role runs. In Pi's `settings.json`:

```json
{
  "subagents": {
    "agentOverrides": {
      "oracle": {
        "model": "openai/gpt-6.2-sol",
        "openai-account": "oracle"
      }
    }
  }
}
```

The account label is the profile name, not its token. This resolves to `openai--oracle/gpt-6.2-sol`. For a Codex profile, use `openai-codex/gpt-6.2-sol` with a separately authenticated `openai-codex--oracle` profile. The pin selects the starting account and also applies to inherited models and configured OpenAI fallback models. Same-family fallbacks that resolve to the pinned account do not count as another launch route. Non-OpenAI models keep their normal behavior. Set `"openai-account": false` in project settings to clear a user pin.

The Pi `/accounts` extension can retry a rate-limited request on another authenticated account that offers the same model, including built-in and named OpenAI/Codex profiles. It tries Codex first, ordered by known remaining usage, then plain OpenAI. Wrapped Codex requests stream over HTTP rather than WebSockets to prevent native replay and stale credentials. It never switches accounts after that request has streamed text, thinking, or a tool call. A credential error (such as HTTP 401/403) ends the turn with `/login` instructions instead of rotating; if a 429 cannot be classified safely, it stops without switching. After logging in, resend the prompt or rerun the child task; it does not resume automatically.

An unknown, signed-out, or model-incompatible named starting account fails before sending a prompt. A named primary gets one launch attempt. If it fails before output on a retryable startup error, it can hand off once to the first eligible configured fallback: either a supported managed local profile (such as `"qwen4/qwen4-subagent-256k"`) or a different named OpenAI/Codex account. This launch-level handoff is blocked on credential errors, output, tool work, cancellation, timeout, or a configured tool budget. A named child reached as a fallback can still rotate within its stream, but it does not get another launch-level handoff.

Account selection is operator-configured only, never a model-call parameter. No credentials are copied, changed, or exported.

Use `model: "inherit"` in agent frontmatter or `agentOverrides.<name>.model` to select the current parent session model explicitly.

## Setting defaults and overrides

Provenance: the flat `agentOverrides` operator layer is kept deliberately (supervisor decision) so an operator can disable, enable, and tune a role without forking shared or package-owned definitions. The provider-scoped override layer stays deleted.

In `~/.pi/agent/settings.json` (user) or the project config settings file (`.pi/settings.json` in standard Pi; project wins):

```json
{
  "defaultModel": "deepseek-v4-pro",
  "subagents": {
    "defaultModel": "deepseek-v4-flash",
    "defaultProvider": "gpu-a",
    "agentOverrides": {
      "oracle": {
        "model": "deepseek-v4-pro"
      },
      "worker": {
        "defaultProvider": "gpu-b"
      }
    }
  }
}
```

For a persistent role override:

```json
{
  "subagents": {
    "agentOverrides": {
      "reviewer": {
        "model": "anthropic/claude-sonnet-4",
        "thinking": "high"
      }
    }
  }
}
```

`subagents.defaultModel` and `subagents.defaultProvider` apply to builtin, package, user, project, and runtime-registered agents. `defaultModel` fills only agents that do not set `model` in frontmatter or in their runtime definition. The same `agentOverrides` block can change `tools`, `skills`, inherited context, prompt text, or disable an agent (see [agents](agents.md)); matching custom-agent frontmatter is replaced for any field set by the override. Runtime-registered agents take only `model`, `defaultProvider`, `openai-account`, `fast`, and `thinking` from `agentOverrides.<name>`; their other definition fields stay owned by the registering extension.

Accepted gap: these global default-model settings have no Fleet writer. Hand-edit the settings file to change them.

## Recommended model tiering (optional)

A setup that works well in practice: route agents by task shape instead of running everything on one model. Four tiers:

1. **Fast workhorse** — the cheapest capable model at low thinking, for recon, lookups, and mechanical edits.
2. **Standard well-scoped** — a mid-tier model at medium thinking, for most delegations: routine multi-file edits, focused reviews, straightforward implementation.
3. **Deep but bounded** — a top reasoning model at high thinking, only for hard tasks that arrive with explicit goals and completion criteria. These models tend to loop on vague goals, so keep them off open-ended work.
4. **Taste and intent** — a model that reads human intent well and makes judgment calls without looping, for ambiguous work: UX and design decisions, product tradeoffs, planning from vague requirements, writing quality.

The routing rule: use the capability tiers (1–3) when the task is well-scoped, and the intent tier (4) when scoping or judging is the task itself. Put the assignments in agent definitions or `agentOverrides`, not in per-call parameters.

Each launch walks the ordered candidate list and starts the child on the first candidate that starts. Only retryable startup/availability failures advance the walk; a child that started executing keeps its outcome, and context-overflow never retries. When every candidate burns its attempts, the launch fails with the configured-candidate diagnostic instead of selecting an unconfigured model. The `/accounts` extension's explicit terminal account-exhaustion message is an exception to same-candidate retries: it has already walked eligible OpenAI/Codex accounts for that exact model ID. Within this launch, skip the exhausted model across both provider families and all named accounts; advance once to the next genuinely different configured candidate only if no output or task work occurred and the existing fallback rules allow it. Ordinary HTTP 429 and transient transport failures retain their prior policy. A later independent launch starts with a fresh candidate list.

## Thinking level defaults

Set `subagents.defaultThinking` to give builtin, package, user, and project agents without a `thinking` value a shared thinking level, independent of the parent session's default. Project settings win over user settings. Matching `agentOverrides.<name>.thinking` replaces frontmatter; otherwise explicit frontmatter remains in effect. `thinking: false` remains an explicit opt-out:

```json
{
  "subagents": {
    "defaultThinking": "medium",
    "agentOverrides": {
      "reviewer": { "thinking": "high" }
    }
  }
}
```

If your provider rejects model IDs with thinking suffixes, set `subagents.disableThinking: true` in user or project settings. That clears bundled builtin thinking defaults in one place. An explicit higher-precedence `agentOverrides.<name>.thinking` value can opt a role back in or replace custom-agent frontmatter thinking.

### Thinking ceiling

Set `subagents.maxThinking` to enforce a hard maximum for every native Pi child. The supported levels, from least to most thinking, are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`:

```json
{
  "subagents": {
    "defaultThinking": "medium",
    "maxThinking": "xhigh"
  }
}
```

Requests above the ceiling fail before child startup; the setting covers frontmatter, `agentOverrides`, and resumed children. Project settings take precedence over user settings. External runners retain their existing behavior.

## Extension defaults

Set `subagents.defaultExtensions` to give builtin, package, user, and project agents without an `extensions` field a shared extension allowlist:

- Absent: preserves Pi's normal ambient extension discovery.
- Empty array: sets `extensions: []` for agents that do not explicitly define it, disabling ambient extension loading.
- Non-empty array: supplies that allowlist to agents that do not explicitly define one.

Project settings win over user settings. Use `agentOverrides.<name>.extensions` for per-agent settings; a matching override replaces custom-agent frontmatter for that field.

```json
{
  "subagents": {
    "defaultExtensions": [],
    "agentOverrides": {
      "researcher": {
        "extensions": ["./tools/research.ts"]
      }
    }
  }
}
```

## Inspecting the live mapping

To see what `pi-subagents` has actually loaded right now:

```text
/subagents-models
/subagents-models reviewer
```

That reports the live runtime mapping, which can differ from settings on disk until you reload Pi.

## Fuzzy model matching

You do not have to spell a model exactly. Model ids are matched fuzzily against the registry, so these all resolve to the same model:

- Provider separator variations: `anthropic/claude-sonnet-4`, `anthropic:claude-sonnet-4`, `anthropic.claude-sonnet-4`
- Id separator variations: `claude-haiku-4.5` vs `claude-haiku-4-5`
- Case differences: `Claude-Sonnet-4` vs `claude-sonnet-4`
- Optional trailing date stamps: `claude-haiku-4-5-20251001` or `claude-haiku-4-5-2025-10-01` vs `claude-haiku-4-5`

Exact `provider/id` matches still win, and a qualified provider query never silently switches providers — it only matches within the named provider. Ambiguous bare ids that exist under multiple providers still require a provider prefix or the current session's provider to disambiguate.

## Model scope enforcement

To keep subagents inside a budget or compliance profile, enforce a model scope. Put `subagents.modelScope` in user or project settings (project overrides user):

```json
{
  "subagents": {
    "modelScope": {
      "enforce": true,
      "strict": true,
      "allow": ["inherit", "openai/gpt-5-*", "openai-codex/gpt-5.6-*"],
      "agents": {
        "worker": { "allow": ["openai-codex/gpt-5.6-luna"] },
        "reviewer": { "allow": ["inherit"] }
      }
    }
  }
}
```

- `allow` is a list of glob patterns matched against the resolved `provider/id` (only `*` is special, case-insensitive). The literal `inherit` means the current parent session model.
- `agents.<name>` adds a second allow-list for that agent. The model must pass both the global list and the matching agent list, so an agent rule cannot weaken the global rule.
- A top-level `enforce: true` with only agent allow-lists restricts only those named agents.
- By default, models from agent frontmatter, `subagents.defaultModel`, or the inherited parent session model only warn and remain available, so existing configurations keep working while you tighten the scope.
- Set `strict: true` with `enforce: true` to reject every resolved out-of-scope model, including inherited models.
- `enforce: true` requires at least one non-empty global or agent `allow` list; otherwise the config is rejected at load time.

Model scope is policy only. It rejects or warns; it does not select a cheaper model.

`inherit` expands in the parent process at each launch. It is never sent to the child as a model id. A nested child therefore inherits its immediate parent's current model, not the original top-level model.

## Profiles and provider model catalogs

Profiles let you generate and save role-to-model assignments from a provider's live catalog. Profiles are stored under `~/.pi/agent/profiles/pi-subagents/`; provider model catalogs are cached under `~/.pi/agent/profiles/pi-subagents/providers/`. The workflow:

```text
/subagents-refresh-provider-models openai-codex
/subagents-generate-profiles openai-codex
/subagents-load-profile openai-codex.quota
```

## Local Strata inference profiles (EVATECH-PC / MacBook)

Native Pi children automatically participate in the shared Strata lease gateway.
The parent and each child use distinct authenticated session UUIDs; the gateway
validates the lease header on managed inference requests. It enforces capacity
globally across both computers, not just inside one workflow.

| Configured role model | Context per child | Simultaneous children |
| --- | ---: | ---: |
| `qwen4/qwen4-subagent-256k` | 262144 tokens | 1 (solo) |
| `qwen4/qwen4-subagents-200k` | 204800 tokens | 2 |
| `qwen4/qwen4-subagents-128k` | 131072 tokens | 3 |
| `qwen4/qwen4-subagents-64k` | 65536 tokens | 4 |
| `qwen4/qwen4-swift` | up to configured cap | 1 |
| `qwen4/qwen4-swift-subagents-200k` | 204800 tokens | 2 |
| `qwen4/qwen4-swift-subagents-128k` | 131072 tokens | 3 |
| `qwen4/qwen4-swift-subagents-64k` | 65536 tokens | 4 |
| `muse-local/muse-glimmer` | 65536 tokens | 1 |

Stock Qwen4 and Swift use distinct weight packs. Each child has its own KV
context. A known, same-variant batch can run two children at up to 200K, three
at up to 128K, or four at 64K, provided the corresponding alias is in Pi's
registry and no child's configured context cap is exceeded. Stock aliases are
`qwen4-subagents-200k`, `qwen4-subagents-128k`, and
`qwen4-subagents-64k`; Swift equivalents use
`qwen4-swift-subagents-`. A solo child retains its configured cap; a late
arrival queues without resizing the running worker. Overflow beyond four Qwen/Swift
children or one Muse child waits automatically for leases to release, rather than
failing on capacity. Incompatible profiles wait for all active leases/inferences
and unload; an identical profile can reuse a freed slot. Mixed variants and Muse
are serialized. Muse has one 64K child slot. Cloud dispatch is independent.
Actual cancellation, configured timeouts, and infrastructure failures still apply.

A managed local child never changes weights or falls back to cloud. A missing
registered alias cannot be launched. Main stock `qwen4` may normalize to the
registered solo child alias, but 64K/128K/192K caps are preserved. Swift
aliases remain Swift. The lease gateway is authoritative across computers.

When the main session uses a managed local model, a delegation releases the
main's own lease and waits for its actual asynchronous run to settle. It then
reacquires the selected main model and Pi replays the full logical transcript
(including delivered child results). GPU KV is not assumed to survive unload.
Cloud-only dispatch from a local main follows this handoff too. On cancellation,
an unfinished child stays tracked and the next local parent request waits; no
unrelated leases are forcibly invalidated. A blocking native `contact_supervisor`
decision temporarily releases its local child's lease so the parent can respond
after any conflicting sibling releases. The parent yields again before the
child resumes. Local blocking `intercom ask` is rejected in favor of this
lease-aware native decision channel; non-blocking messages still work.

Configure the native roles in each host's `settings.json` under
`subagents.agentOverrides`; configure Qwen native roles with an appropriate same-weight alias, register the child aliases
with their verified model-registry contexts, and do not offer either dedicated
child profile as an ordinary main selection.
Remove/disable the superseded standalone `qwen4-server.ts` extension before
enabling this integrated lifecycle. The package now explicitly owns the
local parent and native child leases. Both hosts use their existing gateway
token file and an operator-local `~/.pi/qwen4-shared/gateway.json` with
`{"baseUrl":"http://127.0.0.1:18090"}` on the server or its own Tailscale origin
on the remote host. Only loopback and Tailscale IPv4 origins are accepted.
Never put tokens or private addresses into source control or model instructions.
Restart Pi (not only reload) after package deployment.
