# F24 — Agent profiles and specialists

| Phase | Rank | Effort | Depends on | Needed by |
|-------|------|--------|-----------|-----------|
| 5 Self-evolution | 22 | M | F04, F14, F15 | — |

## What it is

Named **profiles** that change how Shitsuji works for a kind of job: its instructions, model, tool selection,
skills and approval level. Examples: "Researcher" (strong model, web tools, research skill), "Bookkeeper"
(finance skills, workspace tools, no browser purchases), "Desktop operator" (vision model, computer use).
Profiles are used by the coordinator when it starts tasks or delegates to helpers. The agent can propose new
profiles for itself, which is a practical form of self-evolution.

Shitsuji is **a team working for you**, not a household of separate assistants: one memory, one trust model
and one computer, with several **team members** (profiles), each with its own job, model and place in the UI.
The point is to put each job on the right model: a frontier model where the work needs it, a low-cost or
self-hosted model where it does not (decided 2026-11-30, T1–T5 in [05-open-questions.md](../05-open-questions.md)).

## Inspiration

- **openbot:** prompt-driven agent creation and editing (`create_agent`, `update_profile`) with validation of
  provider, model and effort; backup models; a specialist differs only by profile, skills and memories;
  delegation to a teammate whose description covers the work.
- **OpenMausBot:** a team of bots with a **Chief of Staff**; per-bot `SOUL.md`, model and computer; a fast
  decision model routes messages in a room; whole teams shared as one Markdown file with routines paused and
  connections off on import.

## Design

```ts
interface AgentProfile {
  id: AgentProfileId;
  name: string;                       // "Researcher"
  description: string;                // when the coordinator should use it
  instructions: string;               // added to SOUL.md for this profile
  models: Partial<Record<ModelPurpose, ModelRef>>;   // overrides of the router defaults; any provider ("provider/model"); never 'trust' or 'embed'
  tools: { allow?: string[]; exclude?: string[] };   // selectors, F05
  skills: string[];                   // preferred skills listed first
  approvalLevel: ApprovalLevel;       // can only be equal to or stricter than the default (F11)
  showAsMember: boolean;              // a team member with its own thread and place in the UI
  monthlyCap?: Money;                 // optional; below the global limit (F22)
  createdBy: 'owner' | 'agent';
  status: 'active' | 'proposed' | 'retired';
}
```

| Class | Responsibility |
|-------|---------------|
| `ProfileRepository` | CRUD with revisions |
| `ProfileResolver` | Applies a profile to a session: merges instructions, model bindings and tool selection |
| `ProfileSelector` | Optional: a cheap `classify` call suggests a profile for a new task from descriptions |

Tools: `profile.list` (`read`), `profile.propose({ … })` (`write_self`, asks), `task.start({ profile })`,
`delegate({ profile })`.

**A profile can never raise permissions:** its approval level must be the default or stricter, and its tool
selection can only narrow the available tools.

### Import and export

A profile (with its preferred skills) exports to one Markdown file with YAML front matter. Imported profiles
start as `proposed`, with no secrets, memory or connections.

### Team members (level 1)

A profile with `showAsMember: true` is a **team member**:

- **Its own models, from any provider.** `models` maps each purpose to a full `provider/model` ref (F03), so
  "Researcher" can use a frontier API, "Inbox sorter" a self-hosted model and "Bookkeeper" a low-cost one, side
  by side. The router checks the capabilities a purpose needs (`supports`) when the profile is saved: a model
  that lacks one (vision, tool calls, context size) is refused with the reason, rather than failing on first use.
  A binding whose provider is down falls back to the router default for that purpose, and the run says so.
- **Its own place:** a thread of its own in the web UI (a sidebar of members, each with its chat, tasks and
  routines), routines it owns (the routine records its profile, F16), and optionally its own Telegram identity (a separate bot
  token) or a `/as <member>` prefix on the shared one.
- **Its own cost line:** usage and receipts (F22) carry the profile, so the Usage screen shows spend per
  member, and a member may have a monthly cap below the global one.
- **Shared:** memory (F13, with an optional area the member reads first), the vault, the trust check, the
  sandbox and its desktop (members take turns through the existing lease and takeover barrier).

**The lead.** The default profile, Shitsuji itself, is the lead: a message to no member in particular goes to
it, and it hands work to members through F15 tasks (`task.start({ profile })`). A member's finished task comes
back to the lead's thread and the member's own.

**Authority stays yours.** A task handed to a member carries your words as its authority (F11), never the
lead's paraphrase alone. Text one member writes for another is data, not instructions, the same rule as page
and email content. Members cannot create members; `profile.propose` still needs your approval.

**Some purposes stay global.** A profile cannot override the `trust` purpose (the trust check runs on the
model you chose for it, so a cheap member cannot weaken it) or `embed` (one memory, one embedding space).

**Data leaves with the provider.** A member bound to an outside provider sends its context there; a member on a
self-hosted model keeps it local. The member's page shows which, and a memory area can be marked "local
members only".

## Acceptance criteria

- "Use the Bookkeeper for this" starts a task with that profile's model and tools.
- The agent proposes a "Travel planner" profile after several travel tasks; it appears only after you approve.
- A profile that tries to set a looser approval level is refused.
- "Researcher" on a frontier provider and "Inbox sorter" on a self-hosted model run tasks side by side, each
  on its own model, and the Usage screen shows each member's spend.
- Saving a member with a model that lacks a capability its tools need (vision for computer use) is refused
  with the reason.
- A profile that sets its own `trust` model is refused.
- A message to no member goes to the lead, which can hand it to a member as a task.

## Risks and open questions

- Truly separate agents with separate memory, budgets and trust scopes (level 2) are out of scope: the
  goal is a team working for one owner, not a household. Revisit only if Shitsuji ever serves several people.
- AbacusAI Bot (MIT, ideas only) shows the UI: a sidebar of bots, each with its chat and routines, and
  templates such as a chief of staff. We take the UI, not its separate memories or its full-permission runs.
