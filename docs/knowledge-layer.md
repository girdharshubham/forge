# Knowledge layer

Status: built and released in Forge 0.3.0 (the first slice), 0.4.0 (scale, git history and `/forge check`) and 0.5.0 (entries attached to messages and tool output, grounded captures, review and revert). Since 0.6.0 every command is a `/forge` subcommand, and 0.7.0 syncs `knowledge/` between computers. In evaluation on a real project.

## Problem

A long Claude Code session loses knowledge at every compaction. When the context fills, Claude Code replaces the conversation with a summary written by the model, keeps the last few messages, and stops sending everything before them. The next compaction summarises that summary again. Facts that were not relevant on the day of a compaction drop out, and nothing brings them back.

A typical consulting session shows the scale: 22 days, 8 compactions, about 7.5 million tokens of working context replaced by 8 summaries of about 2,500 words each. The summaries stay in the session's transcript file (`~/.claude/projects/<folder>/<session>.jsonl`), but a new session does not load them, and you cannot edit them except by asking Claude.

The facts that matter belong to the project, not the session: a client's systems, environments, people, processes and decisions outlive any one conversation. Today they live in three weak places: the conversation, which compaction erodes; the compaction summaries, which nobody reloads; and Claude's notes in `memory/`, which are organised by event rather than by thing.

## Decisions

- Each project keeps its knowledge in a `knowledge/` folder inside the project. `/forge init` creates it.
- The knowledge layer is the source of truth for facts about the project's world. Claude's notes in `memory/` stay as they are. Moving them into the layer is a separate, one-time job.
- Knowledge is captured automatically before each compaction and before `/clear`, resume, branch or rewind, and on demand with `/forge capture`. What is left at session end is recorded as pending and captured by the next session.
- Accuracy comes before speed. A compaction never runs until the capture of what it will summarise has finished.
- A failed capture is never silent: Forge says so, retries, and asks you before any compaction goes ahead without it.
- Forge holds only code, templates and generic docs. No client data goes into the Forge repo.

## Design

### Layout

`/forge init` creates:

```
<project>/knowledge/
  INDEX.md            one line per entry; the only file loaded automatically; generated
  README.md           the rules for entries, for whoever writes one by hand
  systems/            things that exist: servers, clusters, databases, services, accounts
  environments/       dev, staging, prod and how they differ
  people/             people and roles: who owns, approves or answers what
  processes/          how things are done: releases, access requests, migrations, runbooks
  decisions/          what was chosen, when, by whom and why
  open/               open items: what is pending, on whom, and by when
```

Each type starts small. New types are added when real use needs them.

`INDEX.md` is generated from the entries' frontmatter. Every capture rebuilds it, and so does every run of `/forge init`, so entries written by hand get listed too. `/forge init` never changes any other file that exists.

Where `knowledge/` is in no git repository, `/forge init` starts one there and commits the layout. Forge then commits after each capture, with a subject such as `chore: capture knowledge before this compaction`, so each capture can be reviewed with `git diff` and reverted on its own. The commit runs behind the capture, so a compaction never waits for git. A commit that fails, for example because git has no name and email, is logged once a session, and the captures go on. Where `knowledge/` is inside another repository, Forge commits nothing and leaves that to you.

`/forge check` reports the entry count and size against the limits below, entries whose `type` does not match their folder or whose frontmatter is missing, one name used by two entries, an `INDEX.md` that does not list every entry, and whether captures are committed.

### Entry format

One Markdown file per thing, named after it, for example `systems/orders-db.md`:

```markdown
---
type: system
name: orders-db
summary: PostgreSQL 16 server holding the orders schema, private network only
links: [environments/prod, people/dba-on-call, processes/db-restore]
source: session 2026-06-03, checked with `az postgres flexible-server show`
verified: 2026-06-03
---

- Reachable only from the app network; no public access.
- Backups: point-in-time restore, 35 days.
- Admin login is stored in the vault, never in this file.
```

Rules:

- One entry per thing. A fact about a thing goes in that thing's entry, not in a dated log.
- `links` connect entries, so "which processes use this system" has an answer.
- `source` says where the fact came from. `verified` is the last date it was checked against the live system.
- No secrets, tokens or personal data in any entry. Entries name where a secret lives, never its value.

### Loading

- Forge adds `INDEX.md` to the context blocks that the first user message carries, through a `prompt.context` hook. The engine recomputes these blocks after every compaction and `/clear`, so the index is always back in the context. It is short: one line per entry, with its summary.
- Claude reads a full entry when the work touches that thing.
- Nothing else loads automatically, so the layer stays cheap as it grows.
- The index in the context stops at 40,000 characters, about 10,000 tokens. Past that, each type keeps the same share of its lines, a line per type says how many more `INDEX.md` lists, and the block says that `INDEX.md` has every entry. The file itself stays complete.

### Capture

A capture reads a stretch of the conversation and updates the knowledge files: new entries for new things, changed facts on existing ones, decisions and open items. It ends with a short list of what changed. The files are plain text in the project, so you can review, edit or revert them like any other change.

Capture points:

| When | Event | What Forge does |
| --- | --- | --- |
| Any compaction: `/compact`, the engine's threshold, or a plugin | `session.compact`, whose input holds the messages about to be summarised | Captures the messages since the last capture before calling `next(e)`, so the compaction waits |
| A `precompute` compaction, or a subagent's | `session.compact` with `trigger: precompute`, or with an `agentId` | Passes it through. The compaction that installs a precomputed summary still raises `session.compact` with its own trigger, so it is captured there |
| `/clear`, resume, branch or rewind | `session.load`, before the swap | Captures first. `/clear` drops the context without any summary. `/btw` raises the same event, so a side question also waits for a capture when there is new conversation |
| Session end | `session.end` | Records the stretch since the last capture as pending. The next session in the project captures it in the background |
| On demand | `/forge capture` | Captures pending stretches, then the conversation since the last capture |

Session end cannot capture: one wall-clock bound of 1.5 seconds covers every `session.end` hook and its `$` calls, so no model call finishes there.

The extraction is a `$.model.complete` call with the session's model over the stretch, as plain text, in pieces of at most 300,000 characters. Each call carries the index and the current text of the entries it may change. While all entries together fit in 100,000 characters, a call sees every entry. Past that, a first call at low effort is given the index and the stretch, and lists the paths of the entries the stretch talks about, by any name. The capture call then sees those entries, up to 100,000 characters. Where the first call fails, the capture falls back to the entries whose name the stretch contains, and says so. It does not use `$.model.fork`: a fork sends the main thread's whole last request again with the question after it, which does not fit when the context is full.

Each change the model returns is checked before it is written:

- The path must be an entry under one of the type folders, and the frontmatter's `type` must match the folder.
- An existing entry the call did not see is not changed.
- `$.session.redact` masks credentials in the text.
- The write is conditional on the file's version, so two captures never overwrite each other. A version that moved fails the attempt, and the retry reads the entry again.

After the writes, Forge rebuilds `INDEX.md` from the entries' frontmatter. A capture reports what changed in the transcript.

Failure handling:

1. The compaction waits while the capture runs. There is no time limit on a capture that is still working.
2. If a capture fails, Forge retries automatically, up to 3 attempts, and shows a notice for each one.
3. If all 3 fail, Forge holds the compaction and asks you: retry again, or let it go ahead and capture that stretch later from the transcript with `/forge capture`. The context may be full at this point, so Forge never blocks without asking. Where there is no one to ask (a `-p` run) or you dismiss the question, the compaction goes ahead.
4. A stretch that was compacted without a capture is recorded as pending, and the Forge pane shows it until it is captured. Pending stretches are byte ranges of the session's transcript, kept in `knowledge/.pending.json`, which `/forge init` adds to `knowledge/.gitignore`.
5. A capture hook that throws or overruns its budget lets the compaction go ahead and records the stretch as pending.

### Bringing entries into the conversation

The index alone leaves it to Claude to open an entry. Forge also attaches entries itself:

- **On each message you send** (`prompt.submit`, never for a slash command), Forge attaches:
  - every entry whose file name, `name` or one of its `aliases` the message contains as a whole word. A hyphen after a name still matches, so `billing-api-7f` matches `billing-api`, but `cluster-1` does not match inside `cluster-11`;
  - the entries a low-effort model call picks. It is given the whole index, sent with the prompt cache, the last 6 messages and the new message. This finds references by description, by pronoun or through the recent messages.
- **On each tool result** of the main conversation (`tool.call`), Forge attaches the entries the output names, up to 3.
- At most 6 entries, or 16,000 characters, come with one message. An entry is attached once per conversation; a compaction or a swap clears that, so it comes again when it is next referred to.
- Each attached entry carries a trust mark from its `verified` date: checked on a date, checked over 30 days ago, or never checked. The last two tell Claude to check the live system before acting.
- Where the model check fails, the exact matches still come, and the debug log says so.

### Grounded captures

A capture's reply gives, for every bullet it adds or rewords, a quote from the conversation that shows it, and for every bullet it removes, a quote that shows it no longer holds. Forge checks each quote word for word against the stretch: case, quote marks, dashes and runs of space do not count, and a quote needs at least 3 words. Then:

- an added bullet without a quote found in the stretch is dropped;
- a removed bullet without one is put back;
- a new alias stays only if the stretch uses it;
- a new entry with no grounded bullet is not written.

The capture's notes in the transcript list each dropped or kept fact.

### Review and revert

Where `knowledge/` is its own repository, `/forge review` lists the commits since your last review, with the files each changed, and `/forge review <commit>` shows one. `/forge revert <commit>` runs `git revert`, then rebuilds the index and commits it. A revert that conflicts is aborted, and Forge says so. Arguments must be commit hashes, so no other text reaches git.

### Sync between computers

Every computer keeps a full copy of `knowledge/` and its git history; there is no hub. The peers are the git remotes of `knowledge/`, added with `/forge sync add`, which accepts `user@host:/path` or an absolute path and nothing else. On a project with no `knowledge/`, it clones the peer.

A sync, at session start, before and after each capture and on `/forge sync`, does this for each peer:

1. `git fetch`, with SSH in batch mode and a 5-second connect timeout. A peer that fails is left alone by the automatic syncs for 60 seconds.
2. Merge the peer's branch. A first merge of two folders set up on their own allows unrelated histories.
3. `git push --force` this computer's branch to `forge/from-<name>` on the peer. The peer merges that branch at its next sync, so SSH in one direction is enough.

After a merge, `INDEX.md` is rebuilt and committed. A conflict only in files Forge writes (`INDEX.md`, `README.md`, `.gitignore`, `.gitkeep`) takes the peer's copy. Any other conflict:

- Every capture commit carries a `Forge-Stretch:` trailer with its transcript and byte range.
- If all of this computer's unsynced commits are captures whose transcripts still exist, or commits that only regenerate files, Forge records those stretches as pending, keeps a ref `refs/forge/before-sync-<time>` to the old commits, resets to the peer, and runs each capture again, committing it and clearing it from pending one by one.
- Otherwise, as with an edit by hand, nothing changes: the peer is marked `conflict` in the repository's config, the automatic syncs skip it, and `/forge sync` tries again once you have merged by hand.

Captures, commits and syncs run one at a time under a lock. A hook that finds the lock taken waits in short `sleep` processes, because a hook's 10-second budget counts its own code but not a `$` call in flight.

### Hit counts

Forge counts, across sessions, in its store per project: messages, messages that referred to entries, entries attached by name, by the model check and from tool output, and Claude's own reads of entry files, with those that were already attached. A read of an entry Forge had not attached is a possible miss. `/forge check` and the pane show the counts.

### In the Forge pane

In a project with a `knowledge/` folder, the Forge pane has a `KNOWLEDGE` section above `SUBAGENTS`. It shows:

- the entry count, in all and per type;
- the time of the last capture and what it changed, up to 3 lines;
- each stretch not captured, with why and when, and whether its transcript could not be read;
- what a capture is doing, or that it failed;
- a "Capture now" button (hotkey `k`), which does what `/forge capture` does.

The section is hidden in demo mode, so no real entry shows in a screenshot.

### Staleness

- An entry whose `verified` date is older than a set age, 30 days by default, counts as stale.
- `INDEX.md` marks stale entries, and the Forge pane shows a count, so stale facts are re-checked instead of trusted.

### Isolation

- Each project's knowledge stays in that project's folder. Forge never copies entries between projects.
- The Forge repo contains no client knowledge. Examples in Forge use made-up names.

## First slice

1. `/forge init`: creates the folder layout and an empty `INDEX.md`.
2. Index loading at session start and after compaction.
3. `/forge capture`, the capture points above, and the failure handling.
4. A trial on one real project, seeded by hand with a few entries per type.

## Done when

- `/forge init` creates the layout in a new project.
- A new session in that project starts with the index in context.
- After a compaction, the index is in context again, and the facts from the summarised part are in the entries.
- A capture made to fail is retried 3 times with a notice each time, then the compaction waits for your answer.
- On the trial project, a question about a system that was discussed before a compaction is answered from its entry, not from the summary.

## Confirmed on Claude Code 2.1.334

From the mod API types and from probe sessions with a 100,000-token compaction window (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`):

- `session.compact` fires before every compaction, with `trigger` (`manual`, `auto`, `plugin` or `precompute`), the `messages` being compacted and the summariser's `instructions`. `messages` holds the stretch since the last compaction.
- `prompt.context` sets the context blocks of the first user message, and is recomputed after a compaction or `/clear`. A block the engine does not route by name is sent once, so an index changed in the middle of a conversation reaches the model after the next compaction.
- `session.load` fires before a resume, clear, branch, rewind or `/btw`, and can skip it.
- An `auto` compaction runs in the middle of a turn, before the next model request.
- A hook's 10-second budget counts only its own code. A wait inside a `$` call does not count. A `session.compact` hook on `auto` held for 180 seconds: the engine waited, then compacted, and the turn went on.
- `$.process.run` stops a child after 30 seconds unless the call passes `timeoutMs`.
- `{ skip }` on an `auto` compaction at the threshold leaves the turn running. The engine dispatches `auto` again before each later request while the context grows.
- `$.ui.ask` rejects at once in a `-p` run, with no tool named `AskUserQuestion`.
- The engine stops a run with "Autocompact is thrashing" after three compactions in a row whose context refilled within three turns.
- `$.session.messages({ id })` reads only the running session, so a pending stretch is read from the transcript file instead.
- `context.percent` from `$.session.usage()` and `session.measure` is measured against the model's window, not the compaction window.
- A hooks module can import a sibling file. A function that takes `$` must be declared at the top level of a file, and the state library's `read` takes an atom made in the same file.
- `claude plugin validate` refuses a second hook on the same event without a matcher, so the knowledge layer's session start and end run inside Forge's own hooks.

## Not verified

- What the engine does when you press Esc while a `session.compact` hook holds an `auto` compaction.
- What `{ skip }` does on an `auto` compaction raised by a prompt that is too long. Forge never skips a compaction, so this does not change the design.
- When the engine dispatches a `precompute` compaction. None fired in about 25 `auto` compactions in `-p` runs.
- Whether a row from `$.session.messages({ last: 1 })` always carries a `uuid`. Where it does not, a capture starts from the last compaction and may read rows it captured before.
