# Plugin architecture: a proposal

Status: **proposal, for the owner's review.** Nothing here is built yet. When you approve it (or a changed
version of it), the milestones at the end become issues and a pass plan.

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
2. Every plugin declares what it needs, and **you approve that list** before it runs. Widening the list later
   needs a new approval.
3. A plugin can never get more than its tier allows, whatever its code does. Enforcement is in the sandbox,
   the egress proxy and core, never in the plugin.
4. Shitsuji itself can **propose** installing a plugin (and later write one, F20), but cannot approve one.
5. Anyone can host a catalogue. A catalogue lists plugins; it does not make them trusted.

Non-goals:

- **Third-party code inside core.** Core holds the vault, the mail account and the channels. A plugin running
  there can bypass every trust check, so third-party plugins never run in core (see tier 3).
- **Splitting this repository before the plugin API is stable.** See the milestones.
- **A marketplace with payments, ratings or accounts.**

## Trust tiers

A plugin's tier decides where its code runs and what it can reach. The tier is in the manifest, and the
installer checks that the plugin's contents fit it.

| Tier | What it can contain | Runs where | Reaches | Who may publish |
|---|---|---|---|---|
| **1. Content** | skills (F14), prompt fragments, agent profiles (F24), routine templates (F16), eval scenarios | nowhere: text only | nothing; installed content is **untrusted data**, like a web page | anyone |
| **2. Sandboxed** | tools, MCP servers, desktop helpers, parsers, site helpers | its own process in the sandbox, or its own container; no core access | only what the manifest declares and you approved: hosts through the egress proxy, named vault secrets as proxy placeholders (F12), the workspace or desktop | anyone |
| **3. Core** | model providers, channels, connectors that hold credentials (mail, calendar), vault backends | inside core | everything core reaches | **first-party only**, or code you build or sign yourself |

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
- **Tier 3 stays closed to third parties.** You can still load your own code there through the plugins
  directory, as today, but the installer never fetches tier-3 code from a catalogue.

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
publisher:
  name: Example
  key: ssh-ed25519 AAAA...        # signs releases; pinned on first install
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

permissions:                      # what it needs; shown on the approval card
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
  Inst->>Inst: verify digest + signature, validate manifest, check tier
  Inst->>You: approval card: what it is, publisher, permissions, diff from the last version
  You->>Inst: approve
  Inst->>Inst: build in the sandbox if needed, write plugins.lock, activate
  Inst-->>Agent: tools appear in tool_search on the next step
```

- **Fetching:**
  - The installer fetches one pinned commit or signed release into a quarantine folder that the agent
    cannot write.
  - Dependencies are installed **inside the sandbox**, with install scripts off and a lockfile required.
- **The lockfile:** `plugins.lock` records, for each plugin:
  - the id, version, source and commit;
  - the content digest and the publisher key;
  - the approved permissions.

  The installed copy is immutable and content-addressed, like F20's approved copies.
- **Updates:**
  - Nothing updates on its own by default. Shitsuji tells you that a new version exists.
  - An update with **the same or narrower permissions** can be approved in one tap, or set to automatic per
    plugin.
  - An update that **widens** anything, or changes the publisher key, always needs a full approval, with the
    permission diff shown.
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
      "publisherKey": "ssh-ed25519 AAAA..."
    }
  ]
}
```

- **You add catalogues.** There is no default third-party catalogue. A first-party one may ship later.
- **A catalogue is not trust.** It is a convenience for finding plugins. Trust comes from four checks:
  - your approval of the permissions;
  - the pinned publisher key;
  - the digest matching what was fetched;
  - the tier limits enforced at runtime.
- **Lookalikes:** the approval card always shows the repository URL and the publisher, and it warns when a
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
| M2 | **Tier 1 installs** | `PluginInstaller` for content plugins from a git URL: fetch, verify, approve, lockfile, undo; skills and profiles as the first content | M1, F14 |
| M3 | **Tier 2 runtime** | MCP-stdio plugins in the sandbox; per-plugin egress allowlist; secrets through the vault placeholders; effect derived from permissions; idle stop | M1, F18 MCP, F12 |
| M4 | **First external repository** | one first-party plugin (e.g. weather or a site helper) moved to its own repository and installed through M2/M3 | M2, M3 |
| M5 | **Catalogues and agent proposals** | catalogue format and client; `plugins.search` and `plugins.propose` tools; update notices; revocation | M4 |
| M6 | **Forged tools as plugins** | F20 publishes an approved forged tool as a local tier-2 plugin, same lockfile and rollback | M3, F20 |

M1 and M2 are small enough for one pass alongside other work. M3 belongs in the F18 pass, because MCP is
built there.

## What we borrow, and what we do not

From DeepSeek Harness and Cordis, ideas only:

- **Borrowed:**
  - undoable registrations and clean unloading;
  - events with an explicit dispatch mode that is part of their contract;
  - capability seams (an interface, its providers, its consumers);
  - layered configuration, which our profiles (F24) can use;
  - their PTC mode, which is a separate proposal (#169).
- **Not borrowed:**
  - **In-process third-party plugins and a market that installs code into the harness.** Their safety notice
    says plainly that this is unaudited and that untrusted plugins can leak credentials. That is acceptable for
    a developer tool, not for an assistant that holds your mail.
  - **Services resolved by key from a shared context.** Our explicit composition root keeps "what can reach
    the vault?" answerable by reading one file, and we keep that property.

## Open questions for the owner

1. **Tier 3 for others:** should third-party core plugins (channels, model providers) ever be installable
   when signed by a key you trust, or stay limited to your own plugins directory?
2. **Signatures:** SSH signing keys (simple; GitHub already shows them) or Sigstore (keyless, but needs an
   online service)? Or only commit pinning plus digests at first?
3. **Automatic updates:** off for everything, or allowed per plugin when permissions do not widen?
4. **The plugins directory:** keep loading the owner's own `.js` files into core as today, or move that to
   "tier 3, local, listed in `plugins.lock`" so everything goes through one path?
5. **Where first-party plugins live:** under your GitHub account, or a dedicated organisation?
6. **Catalogue format:** our own JSON (above), or follow the MCP registry's format where it fits, so MCP
   servers listed there can be installed with a Shitsuji manifest added?
7. **Order:** M1 and M2 in the next pass, or wait until the browser work (S58–S62) is done?
