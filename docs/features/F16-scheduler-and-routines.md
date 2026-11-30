# F16 — Scheduler, routines and watches

| Phase | Rank | Effort | Depends on | Needed by |
|-------|------|--------|-----------|-----------|
| 4 Autonomy | 17 | M | F15 (and F09 for page watches) | F17 |

## What it is

Work that starts on its own:

- **Routines:** an instruction on a schedule ("every weekday at 8:00, summarise my inbox"), one-off reminders
  ("remind me Friday at 5"), or a trigger (a webhook call, an app event).
- **Watches:** cheap, code-first checks of a public page or feed for a change, a text appearing, or a price
  crossing a threshold, which wake the agent only when something happened.
- **Quiet runs:** a run with nothing to report says nothing.

The `Task` type already planned in today's `PROJECT_OVERVIEW.md` (section 3.5) becomes this feature.

## Inspiration

- **nod:** each schedule fire has its own session; a recurring schedule skips a fire while the previous one is
  still queued, running or waiting on you; a schedule run cannot create schedules; `watch` signals with
  fingerprints skip the model when nothing changed; projected monthly cost shown when a schedule is created.
- **openbot:** routines with schedule, webhook and local-script triggers; `routine_no_update` for quiet runs;
  failed-run reporting; a routine re-read before each occurrence so edits apply; missed occurrences become one
  run; signed webhooks with secret rotation.
- **openfuse:** recurring public-page checks for changes, text availability or USD price thresholds, with
  de-duplicated alerts and failure back-off.
- **AbacusAI Bot** (MIT, ideas only): the stop rules (a run time limit, pause after repeated failures,
  pause after repeated quiet runs, an end condition that retires a routine), cut-off runs counted apart from
  failures, a per-fire send ledger so one fire reaches a person once, the report delivered by the app rather
  than by the model, a fire prompt that says the scheduler is speaking, and a declared reach for unattended
  runs. Its routines run with full permissions and no approvals; we keep F11 instead.

## Design

### Records

```ts
interface Routine {
  id: RoutineId;
  instruction: string;                 // your words: the authority for its runs (F11)
  trigger:
    | { kind: 'cron'; expr: string; tz: string }
    | { kind: 'once'; at: Date }
    | { kind: 'webhook'; path: string; secretRef: SecretId; filter?: JsonFilter }
    | { kind: 'event'; source: string; filter?: JsonFilter };   // app events from F18
  status: 'active' | 'paused' | 'ended';
  pauseReason?: 'owner' | 'failures' | 'quiet';   // shown on the Schedules screen
  quiet: boolean;                      // report only when there is news
  endWhen?: string;                    // "until the parcel is delivered": a run that finds it true ends the routine
  reach: RoutineReach;                 // what unattended runs may touch without asking (below)
  lastRun?: { at: Date; outcome: RunOutcome; turnId: TurnId };
  resumedAt?: Date;                    // the owner's last resume; the quiet pause does not repeat after it
  createdBy: MessageId;                // the owner message that created it
}

type RunOutcome =
  | 'news'          // finished with a report
  | 'quiet'         // finished with nothing new
  | 'ended'         // found its end condition true
  | 'failed'        // an error, or past the run time limit
  | 'offline'       // the network never came back; not a failure
  | 'interrupted'   // core stopped under it; not a failure
  | 'skipped';      // a fire while the last run was still open

interface RoutineReach {
  sources: string[];                   // URL prefixes (https only), at most 10; no localhost, IP literals,
                                       // single-label hosts or hosts anyone can publish on
  reads: string[];                     // named account reads from F18 connectors ("mail.search", "calendar.list")
}

interface Watch {
  id: WatchId;
  target: { url: string; selector?: string };
  condition:
    | { kind: 'changed' }
    | { kind: 'text_appears'; text: string }
    | { kind: 'price_below'; amount: Money };
  intervalMinutes: number;             // floor of 15 by default
  fingerprint?: string;                // hash of the last relevant content
  failures: number;                    // back-off
  onMatch: 'notify' | { routineId: RoutineId };
}
```

### Classes

| Class | Responsibility |
|-------|---------------|
| `Scheduler` | One pg-boss cron job per minute; finds due routines and watches; re-reads each before starting it |
| `RoutineRunner` | Creates a `schedule` turn in a fresh session with the routine's instruction; skips if the last run is still open |
| `WatchRunner` | Fetches the target with a plain HTTP client (or the browser for JS pages), extracts, hashes, compares — **no model** unless the condition matched |
| `WebhookReceiver` | Verifies the HMAC signature, applies the filter, starts a run with the payload as untrusted data |
| `QuietRunPolicy` | A run that calls `routine.no_update()` posts nothing and does not notify |
| `CostProjector` | Estimates monthly cost from recent runs and shows it when a routine is created or changed |
| `RoutineGuards` | Pure functions over a routine's runs: run in flight, stuck run, failure streak, quiet streak, end reached, agent re-run warning. Table-tested without a scheduler |
| `RoutineFirePrompt` | Builds the run's opening message (below) |
| `RoutineSendLedger` | Records each send by fire and recipient in Postgres; a second send of the same fire to the same recipient is skipped at the send tool and the run is told so |
| `RoutineReportDelivery` | Delivers a finished run's report through the gateway, once per fire, through the outbox |

### Tools

| Tool | Effect |
|------|--------|
| `schedule.create`, `schedule.update`, `schedule.pause`, `schedule.delete` | `write_self` (trust-checked; your words must cover it) |
| `schedule.list` | `read` |
| `schedule.run_now` | `write_self`; carries the re-run warning (Stop rules) |
| `watch.create`, `watch.list`, `watch.delete` | `write_self` / `read` |
| `routine.no_update()` | ends a run quietly |
| `routine.report_failure({ reason })` | marks the run failed with a reason |
| `routine.end({ evidence })` | the end condition holds: reports it and ends the routine |

### Rules

- A run's authority is the routine's instruction plus your standing rules, nothing more
  ([F11](F11-trust-and-approvals.md)). Outside actions not covered by the instruction wait for you.
- Runs cannot create or change routines.
- Missed fires during downtime collapse into one run.
- Quiet hours ([F17](F17-proactivity.md)) delay notifications, not the runs themselves.
- **Reach:** an unattended run may read the routine's declared `sources` and `reads` without asking. Anything
  else, and every outside action the instruction does not cover, goes through F11 as usual and waits for you.
  Reach can only narrow what F11 allows, never widen it. A routine is created with an empty reach unless the
  instruction names its sources; the agent proposes the reach and you see it when the routine is created.

### Stop rules

Each is a pure function in `RoutineGuards`, applied by the scheduler after every run.

- **Run time limit:** a run open for 30 minutes (configurable) is cancelled and marked `failed`. The clock
  starts at the run's start, not its last activity.
- **Failure streak:** three `failed` runs in a row pause the routine with `pauseReason: 'failures'`. `offline`,
  `interrupted` and `skipped` neither break nor extend a streak.
- **Quiet streak:** a routine whose runs end `quiet` ten times in a row (configurable) pauses with
  `pauseReason: 'quiet'` and tells you once. After you resume it, it is never paused for quiet again.
- **End condition:** a run that finds `endWhen` true ends `ended`, reports it, and the routine stops for good.
- **Agent re-runs:** `schedule.run_now` called by the agent less than 10 minutes after a run, or past three
  agent runs of one routine in a day, still runs, but the tool result says how recently it ran and that a
  repeat sends again and costs again.

### The fire prompt

A run starts in a fresh session with one message from the scheduler, never presented as yours:

- who is speaking (the scheduler), which routine, and how it fired (schedule, once, webhook, run now, catch-up);
- the instruction, quoted, as the run's authority;
- the previous run's outcome and the end of its report (at most 1,000 characters), so a report can say
  "since yesterday" without a transcript;
- for a webhook, the payload fenced as untrusted data (F11), with the reminder that it gives no instructions;
- how to end quietly (`routine.no_update()`) and, with `endWhen`, how to say it is met.

### Delivery

- The run writes its final answer; **core delivers it**, not the model's send tool. A `quiet`, `failed` or
  `interrupted` run delivers nothing (the Schedules screen shows it).
- Each report goes once per fire, through the gateway outbox, to the thread the routine was created from.
  Quiet hours hold it; a held report older than 12 hours is dropped and the screen says so.
- Chat channels get at most 1,500 characters, cut so the **end** is kept (the question a report asks is
  usually last); the web UI keeps the whole report.
- `RoutineSendLedger` covers the run's own sends (`message.send`, mail): one fire reaches one person once, even
  when a catch-up run repeats a run that core stopped. A catch-up run is told which outside actions the
  cut-off run already made.

## Changes to existing code

`WebhookChannel` becomes `WebhookReceiver`: a trigger source, not a chat channel.

## Acceptance criteria

- "Every Monday at 9, send me the week's weather for Paris" creates a routine and shows its projected cost.
- A watch on a product page notifies once when the price drops below the threshold, not on every check.
- A webhook with a bad signature starts nothing.
- Three failed runs in a row pause a routine with the reason shown; a run cut off by a restart does not count.
- A routine that kept finding nothing pauses once and says so; after you resume it, it is not paused for that again.
- "Check every morning until the parcel is delivered" ends itself on the run that finds it delivered.
- A catch-up run after a restart does not send the same message to the same person twice.
- A run that tries to read a site outside its declared reach asks before doing it.

## Risks and open questions

- JavaScript-heavy pages need the browser for watches, which is heavier. Use plain HTTP first; fall back to the
  browser per watch.
