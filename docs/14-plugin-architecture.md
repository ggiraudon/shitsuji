# Plugin architecture: a proposal

Status: **proposal, with the owner's decisions of 2026-11-30 included** (Z1–Z5 in
[05-open-questions.md](05-open-questions.md#plugin-architecture-decided-2026-11-30)). Nothing here is built
yet. The milestones at the end become issues and part of the sixth pass plan.

The idea in short:
- Shitsuji grows through plugins that can live in their own git repositories.
- A manifest says what each plugin is and what it needs.
- Shitsuji can install plugins itself, but only after your approval.
- In time, other people can host their own plugin catalogues.

This document covers what exists today, the trust model that makes this safe, the manifest, the install flow,
catalogues, and the order to build it in.

Related: [F05](features/F05-tool-system.md) tools, [F12](features/F12-secrets-vault.md) vault,
[F14](features/F14-skills.md) skills, [F18](features/F18-integrations-mcp.md) MCP and connectors,
[F20](features/F20-tool-forge.md) tool forge, [F21](features/F21-self-modification.md) self-modification,
[F24](features/F24-agent-profiles.md) profiles. Ideas from DeepSeek Harness and its Cordis framework (MIT),
ideas only, no code taken; see [What we borrow](#what-we-borrow-and-what-we-do-not).

## What exists today

Shitsuji already has a plugin seam, built in the first pass:

- **`ShitsujiPlugin`** (`ports/Plugin.ts`): a manifest (`id`, `name`, `version`, `provides`) and a
  `register(ctx)` that may only use the registration context. That context can add model providers,
  channels, tools and context injectables.
- **`PluginManager`** (`application/PluginManager.ts`):
  - It refuses a registration the manifest does not declare, and a name another plugin already claimed.
  - It stages what `register` adds and commits it only on success, so a failed plugin leaves nothing behind.
- **Built-in plugins** (`packages/core/src/plugins/`): core tools, web tools, Telegram and webhook channels,
  the OpenAI-compatible and Anthropic providers.
- **A plugins directory** (`plugins.directory`, `composition/loadPluginsFromDirectory.ts`): the owner can drop
  `.js` files there, and they load **inside core with core's permissions**.
- **Text and sandboxed extensions** are designed but not built:
  - skills as folders of Markdown (F14);
  - MCP servers, run outside core, with untrusted output (F18);
  - forged tools with a `tool.yaml` manifest that run only in the sandbox (F20).

What is missing for the idea above:

| Gap | Today |
|---|---|
| Plugins outside this repository | Only the owner's local folder, loaded as trusted code |
| A manifest that says what a plugin **needs** | `provides` lists what it registers, not what it touches (network, secrets, desktop) |
| Loading and unloading at runtime | `register` runs once at startup; tools stay until a restart |
| Install, update and removal | None: copy files by hand and restart |
| Pinning and integrity | None: whatever is in the folder runs |
| Catalogues | None |

## Goals and non-goals

Goals:

1. A plugin can live in its own git repository, be installed from a URL or a catalogue, be updated and be
   removed, **without a core release and without a restart**.
2. Every plugin declares what it needs. Before it runs, you see **a clear warning of the access it gets** and
   **accept the risk** (Z2). Widening the list later needs a new acceptance.
3. A plugin can never get more than its tier allows, whatever its code does. Enforcement is in the sandbox,
   the egress proxy and core, never in the plugin.
4. Shitsuji itself can **propose** installing a plugin (and later write one, F20), but cannot accept one: only you accept the risk.
5. Anyone can host a catalogue. A catalogue lists plugins; it does not make them trusted.

Non-goals:

- **Signatures and publisher identity** in the first phases (Z1). We test technical feasibility first.
  Integrity comes from a pinned commit and a content digest, which detect a change but say nothing about who
  published it. Signatures are a much later phase.
- **Splitting this repository before the plugin API is stable.** See the milestones.
- **A marketplace with payments, ratings or accounts.**

## Trust tiers

A plugin's tier decides where its code runs and what it can reach. The tier is in the manifest, and the
installer checks that the plugin's contents fit it.

| Tier | What it can contain | Runs where | Reaches | Who may publish |
|---|---|---|---|---|
| **1. Content** | skills (F14), prompt fragments, agent profiles (F24), routine templates (F16), eval scenarios | nowhere: text only | nothing; installed content is **untrusted data**, like a web page | anyone |
| **2. Sandboxed** | tools, MCP servers, desktop helpers, parsers, site helpers | its own process in the sandbox, or its own container; no core access | only what the manifest declares and you approved: hosts through the egress proxy, named vault secrets as proxy placeholders (F12), the workspace or desktop | anyone |
| **3. Core** | model providers, channels, connectors that hold credentials (mail, calendar), vault backends | inside core | **everything core reaches**: the vault, mail, channels, the database | anyone, but installing one means accepting **full access** (Z2) |

Notes:

- **Most useful third-party plugins are tier 2.** A shop helper, a bank-statement parser or a weather API is
  a sandboxed tool with one allowed host.
- **Tier 2 uses MCP as its protocol.** A tier-2 plugin is an MCP server (stdio) plus a Shitsuji manifest.
  That reuses the MCP ecosystem and F18's `McpToolAdapter`, and forged tools (F20) can use the same runner
  later. Core never trusts the server's own annotations (`readOnlyHint` and similar) above what the manifest
  and the approval say.
- **A tool's effect follows from its permissions.** A tool that may reach the network is at least `external`
  unless every allowed host is approved as read-only. A tool that writes the workspace is `write_local`. The
  manifest may declare a *higher* effect, never a lower one.
- **Tier 3 is installable from anywhere, at your own risk (Z2).** Its warning is the strongest one:
  - it says in plain words that the plugin can read your vault, mail and messages and act as Shitsuji;
  - it needs an explicit "I accept the risk" confirmation, not just an approve button;
  - it is never pre-selected.

  Proposal (not a decision): the agent may propose tier-1 and tier-2 installs, but a tier-3 install only
  starts from you.

## The manifest

One manifest format for every tier, `shitsuji-plugin.yaml` at the root of the plugin's repository. It extends
today's `PluginManifest` and folds in F20's `tool.yaml`, so forged tools become one more source of tier-2
plugins.

```yaml
manifest: 1
id: com.example.weather          # reverse-DNS style; unique; the catalogue cannot change it
name: Weather
version: 1.4.0
description: Current weather and forecasts from Open-Meteo.
tier: sandboxed                   # content | sandboxed | core
publisher: Example               # informational only; no signatures yet (Z1)
shitsuji: ">=0.6 <0.8"            # compatible core versions

provides:
  tools:
    - name: weather.forecast
      description: Forecast for a place, up to 7 days.
      effect: read
  skills: [skills/trip-weather]   # tier-1 content may ride along with a tier-2 plugin

runtime:                          # tier 2 only
  kind: mcp-stdio
  command: [node, dist/server.js]
  target: workspace               # or desktop, or container (own Compose service, later)
  limits: { timeout_s: 30, memory_mb: 256 }

permissions:                      # what it needs; shown on the risk card
  network:
    allow: [api.open-meteo.com]   # through the egress proxy; nothing else resolves
    readOnly: true                # GET only, so the tools may stay "read"
  secrets: []                     # e.g. [{ ref: weather-api, as: WEATHER_KEY, hosts: [api.example.com] }]
  files: none                     # none | workspace | handoff
  desktop: false
  browser: false
```

Checks before install:

- The schema is valid, and the `id` matches the catalogue entry and the previous install.
- The contents fit the tier:
  - a `content` plugin has no executable files and no `runtime`;
  - a `sandboxed` plugin has no core entry point.
- Each declared effect is at least what the permissions imply.
- Paths stay inside the package after links are resolved (as for skills in F14).

## Installing, updating and removing

```mermaid
sequenceDiagram
  participant You
  participant Agent as Shitsuji (agent)
  participant Inst as PluginInstaller (core)
  participant Q as Quarantine folder
  You->>Inst: install from URL or catalogue (UI, Telegram or the agent's proposal)
  Agent-->>Inst: plugins.propose(id, reason): write_self, always asks
  Inst->>Q: fetch the exact commit / release, no install scripts run
  Inst->>Inst: compute the digest, validate the manifest, check the tier
  Inst->>You: risk card: tier, access in plain words, source URL, diff from the last version
  You->>Inst: accept the risk
  Inst->>Inst: build in the sandbox if needed, write plugins.lock, activate
  Inst-->>Agent: tools appear in tool_search on the next step
```

- **The risk card (Z2):** before anything runs, you see:
  - the tier, with a warning written for that tier;
  - what the plugin will be able to reach, in plain words ("can send requests to api.open-meteo.com",
    "can use your weather-api secret", "can read and change your workspace", or, for tier 3, "has full
    access to Shitsuji, including your vault, mail and messages");
  - the source URL and the commit.

  There is no signature check, so the card says that nobody has vouched for the code. Installing means
  accepting the risk. Tier 3 needs the explicit confirmation described under the tiers.
- **Fetching:**
  - The installer fetches one pinned commit into a quarantine folder that the agent cannot write.
  - Dependencies are installed **inside the sandbox**, with install scripts off and a lockfile required.
- **The lockfile:** `plugins.lock` records, for each plugin:
  - the id, version, source and commit;
  - the content digest;
  - the permissions you accepted, and when.

  The installed copy is immutable and content-addressed, like F20's approved copies.
- **Updates (Z3):**
  - You can mark a source as **trusted**: a plugin's repository, or a whole catalogue. Doing so is at your own
    risk, and the setting says so.
  - From a trusted source, an update whose permissions are **the same or narrower** installs on its own.
    Shitsuji tells you afterwards, and rollback stays one tap.
  - From a source you have not marked trusted, Shitsuji tells you that a new version exists and you accept it
    in one tap.
  - An update that **widens** anything always shows the risk card again, with the permission diff, wherever it
    comes from.
- **Removal:** it undoes everything the plugin registered (see the next section), stops its process, and
  deletes its copy. Data it wrote to the workspace stays, and you are told where.
- **Rollback:** the previous approved version stays on disk, so rollback is one tap, as in F20.
- **Health:** a plugin whose tools keep failing is disabled, and you are told (F20's `ToolHealthMonitor`).

## Loading at runtime: undoable registrations

The idea taken from Cordis is that **every registration can be undone**. Today `PluginManager` collects
registrations once. The change:

- Each `add*` call returns a disposer, and the manager keeps them per plugin. Unloading a plugin runs its
  disposers in reverse order, so its tools, injectables, listeners and timers go with it.
- **Turns keep a snapshot.** A running turn keeps the tool list and context it assembled. A plugin loaded or
  removed mid-turn takes effect at the next step. This matches the rule `PluginRegistrationContext` already
  states for injectables.
- **Prompt cache:** new tools are appended to the deferred list (F05). Nothing already sent is reordered, so
  an install does not break the provider's cache for the whole prefix.
- **Tier 2 processes** are started on first use and stopped when idle, so ten installed plugins do not cost
  ten running processes (memory, see #162).
- **The registration context gains, in this order:**
  - `addSkills` (tier 1);
  - `addEventListener`, with an explicit dispatch mode: observe, or around the step, the way the tool
    pipeline middlewares work today;
  - `addRoutineTemplates`.

  Each one is checked against the manifest the same way `provides` is checked today.

This is also what F19 (learned skills), F20 (forged tools) and F21 (self-modification) need: the agent adds
a capability, you approve it, and it can be removed or rolled back cleanly.

## Catalogues

A catalogue is a static index: a JSON file at an HTTPS URL or in a git repository.

```json
{
  "catalogue": 1,
  "name": "Example plugins",
  "plugins": [
    {
      "id": "com.example.weather",
      "repo": "https://github.com/example/shitsuji-weather",
      "versions": [
        { "version": "1.4.0", "commit": "<sha>", "digest": "sha256:<…>", "tier": "sandboxed" }
      ],
      "publisher": "Example"
    }
  ]
}
```

- **The format is our own (Z4):** a small JSON index, versioned by its `catalogue` field.
  - The MCP registry describes MCP servers only. It has no tiers, no content plugins, and none of our
    permission model.
  - An importer can come later: it turns an MCP registry entry into a tier-2 entry and adds the manifest
    fields. That keeps MCP servers one step away without tying our format to theirs.
- **You add catalogues.** There is no default third-party catalogue. A first-party one may ship later.
- **A catalogue is not an endorsement.** It is a convenience for finding plugins. What protects you:
  - the risk card you accept;
  - the digest matching what was fetched;
  - the tier limits enforced at runtime.

  Marking a catalogue as trusted (Z3) only lets updates that don't change permissions install on their own.
- **Lookalikes:** the risk card always shows the repository URL and the publisher, and it warns when a
  new plugin's id or name is close to an installed one.
- **Revocation:** a catalogue may list revoked versions. Shitsuji disables a revoked plugin and tells you. It
  does not delete your data.
- **The agent can search catalogues** to suggest a plugin when it lacks a capability. This is where the
  "tool librarian" idea could connect later. Search results are untrusted text.

## Repositories and naming

- **The name "plugin"** stays, because the code already uses it.
- **First-party plugins** can move to their own repositories once the API is stable, for example
  `shitsuji-plugin-weather`. They are built and tested against a published `@shitsuji/plugin-sdk` package
  that contains only the plugin-facing types: the manifest schema, the registration context and the tool
  base class. That package is the compatibility promise, so it is versioned with care.
- **Core plugins stay in this repository.** Model providers, channels, connectors and the vault are core.
  Moving them out would just add version bumps.

## Milestones

Each milestone is useful on its own. Only M1 touches today's code.

| # | Milestone | What lands | Depends on |
|---|---|---|---|
| M1 | **Plugin API v2 in the monorepo** | manifest v1 schema with `tier` and `permissions`; disposers and unload in `PluginManager`; per-turn snapshots; built-in plugins migrated; `@shitsuji/plugin-sdk` extracted as a workspace package | — |
| M2 | **Tier 1 installs** | `PluginInstaller` for content plugins from a git URL: fetch a pinned commit, digest, risk card, lockfile, undo; skills and profiles as the first content | M1, F14 |
| M3 | **Tier 2 runtime** | MCP-stdio plugins in the sandbox; per-plugin egress allowlist; secrets through the vault placeholders; effect derived from permissions; idle stop | M1, F18 MCP, F12 |
| M4 | **First external repository** | one first-party plugin (e.g. weather or a site helper) moved to its own repository and installed through M2/M3 | M2, M3 |
| M5 | **Catalogues and agent proposals** | catalogue format and client; trusted sources and automatic updates that keep permissions (Z3); `plugins.search` and `plugins.propose` tools; update notices; revocation | M4 |
| M6 | **Forged tools as plugins** | F20 publishes an approved forged tool as a local tier-2 plugin, same lockfile and rollback | M3, F20 |
| M7 | **Signatures** (much later, Z1) | publisher keys, signed releases, key pinning, key-change warnings | M5, and a working ecosystem |

**Timing (Z5).** This work starts **after the browser (S62)**, as part of the sixth pass with F12 and F18:

- M1 and M2 come early in that pass.
- M3 is built together with F18's MCP support, which it reuses.
- M4–M6 follow once M3 works on real plugins.

Why not now:
- Nothing being built today needs it.
- The browser is the current priority.
- The plugin API v2 should be shaped by its first real users (MCP servers, skills, the vault's secret
  placeholders), and none of those exists yet. Designing it before them risks a second redesign.

## What we borrow, and what we do not

From DeepSeek Harness and Cordis, ideas only:

- **Borrowed:**
  - undoable registrations and clean unloading;
  - events with an explicit dispatch mode that is part of their contract;
  - capability seams (an interface, its providers, its consumers);
  - layered configuration, which our profiles (F24) can use;
  - their PTC mode, which is a separate proposal (#169).
- **Not borrowed:**
  - **Installing code into the harness as an ordinary step.** Their safety notice says plainly that this is
    unaudited and that untrusted plugins can leak credentials. We allow it (tier 3), but only behind the
    strongest risk card and a confirmation you give yourself. Most plugins stay in tier 1 or 2, where the
    limits are enforced outside the plugin.
  - **Services resolved by key from a shared context.** Our explicit composition root keeps "what can reach
    the vault?" answerable by reading one file, and we keep that property.

## Decisions and open questions

Decided on 2026-11-30 (recorded as Z1–Z5 in [05-open-questions.md](05-open-questions.md)):

- **Z1 Signatures:** none in the first phases; we test feasibility first. Commit pinning and digests give
  integrity. Signatures are M7, much later.
- **Z2 Third-party plugins:** installable without a signature, in every tier. You get a clear warning of the
  access the plugin will have and accept the risk; tier 3 warns of full access and needs an explicit
  confirmation.
- **Z3 Updates:** an update that keeps or narrows permissions installs on its own when its repository or
  catalogue is marked trusted by you, at your own risk. Anything that widens permissions asks again.
- **Z4 Catalogue format:** our own small JSON index, with an MCP registry importer possible later.
- **Z5 Timing:** after the browser (S62), in the sixth pass with F12 and F18.

Still open, none of them blocking M1:

1. **The plugins directory:** keep loading your own `.js` files into core as today, or move that to "tier 3,
   local, listed in `plugins.lock`", so everything goes through one path? (Proposal: one path.)
2. **Where first-party plugins live:** under your GitHub account, or a dedicated organisation? Needed at M4.
3. **Signature scheme** (SSH signing keys or Sigstore): only at M7.
