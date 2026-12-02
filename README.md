# Forge

Forge is a Claude Code mod. It draws a status board in a pane beside the chat.

![The Forge pane with sample data from /forge demo](docs/forge.png)

- A pixel art banner: a starry night with a duck that holds a lightsaber, the word FORGE and a crescent moon. By day the sky turns blue, with a sun and clouds.
- A summary line: review requests, running subagents, failing CI and your next meeting.
- Subagents: the subagents of this session, with their status. Click a row to open its transcript.
- Schedule: today's meetings from Google Calendar, with a line for the current time.
- Assigned to you: your assigned PRs, the issues you touched last, and issues closed lately.
- GitHub: review requests, your open PRs with CI and review state, assigned issues, and merges from the last 14 days.
- Knowledge: the project's knowledge/ folder, with entries per type, the last capture, and anything not captured yet. Shown in projects that ran /forge init.

Forge refreshes every 15 minutes. It reads the subagents every 5 seconds. It shows a toast and a desktop notification when a review request arrives, CI fails on one of your PRs, a subagent finishes or fails, or a meeting starts in 5 minutes.

## Install

At the prompt of a terminal session:

```
/plugin install forge --marketplace girdharshubham/forge
```

From a shell:

```
claude plugin install forge --marketplace girdharshubham/forge
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `girdharshubham/forge`, then Add plugin.

## Requirements

- The GitHub CLI, `gh`, signed in, while the GitHub option is on. Forge only reads from GitHub.
- The Google Calendar connector, for the schedule. Without it the schedule says so and the rest of the board works.
- The fullscreen renderer, so the pane docks beside the transcript: run `/tui fullscreen` and start Claude Code again.

## Options

Set these when you install, or later in the config menu.

| Option | What it sets | Default |
| --- | --- | --- |
| GitHub | `on` shows your GitHub work: review requests, PRs, CI, assigned issues and merges. `off` runs no `gh` command and leaves the GitHub section, Assigned to you, and the review and CI counts out of the pane. | `on` |
| GitHub orgs | Comma-separated orgs or users to search. Empty searches all of GitHub. | empty |
| Time zone | The IANA time zone for the schedule and the banner, such as `Europe/Berlin`. Empty uses this computer's time zone. | empty |
| Time zone label | The short name shown next to times, such as `CET`. Empty uses this computer's short name, or the time zone when you set one. | empty |
| Repo short names | Comma-separated `owner/repo=name` pairs that shorten long repository names. | empty |

## Support Forge

Forge is free. If it saves you time, you can sponsor its upkeep at https://github.com/sponsors/girdharshubham.

## License

Apache-2.0. See `LICENSE`.

## Use

Every command is `/forge` followed by a word. `/forge help` lists them, and so does any word Forge does not know.

| Command | What it does |
| --- | --- |
| `/forge` | Opens the pane. |
| `/forge help` | Lists the commands. |
| `/forge refresh` | Refreshes the board now. |
| `/forge demo` | Fills the pane with sample data, for screenshots and demos. Nothing real is read or shown while it is on. Run it again to go back. |
| `/forge init` | Sets up `knowledge/` in the project, or rebuilds its index. See [Knowledge](#knowledge). |
| `/forge capture` | Captures knowledge from this conversation now. |
| `/forge check` | Checks `knowledge/` and shows how often entries reached the conversation. |
| `/forge review [commit]` | Lists the captures since your last review, or shows one. |
| `/forge revert <commit>` | Undoes a capture. |

In the pane, `r` refreshes, `g` hides or shows the GitHub section, and `k` captures knowledge now. Click the duck, or press `d`, and it shows you some lightsaber-fu.

## Knowledge

A long session forgets: each compaction replaces the conversation with a summary, and facts that did not seem important that day drop out. Forge keeps the facts about your project's world in a `knowledge/` folder in the project, one Markdown file per thing, and brings the right files back into the conversation when you need them.

### Set up a project

1. Start Claude Code in the project's root folder. Always start sessions there: Forge looks for `knowledge/` in the folder the session starts in.
2. Run `/forge init`. It creates:
   - `knowledge/` with a folder per type: `systems/`, `environments/`, `people/`, `processes/`, `decisions/` and `open/`;
   - `knowledge/README.md`, the rules for entries;
   - `knowledge/INDEX.md`, one line per entry, which Forge rebuilds from the entries;
   - a git repository in `knowledge/`, where the folder is in no other repository. Forge commits each capture there.
3. To start with what you already know, write entries by hand from your docs and notes, following `knowledge/README.md`. Then run `/forge init` again to rebuild the index, and `/forge check` to find mistakes.

An entry looks like this:

```markdown
---
type: system
name: orders-db
summary: PostgreSQL 16 server holding the orders schema
aliases: [the order store]
links: [environments/prod, people/dba-on-call]
source: session 2026-12-03, checked with `psql -c 'select version()'`
verified: 2026-12-03
---

- Reachable only from the app network.
- Backups: point-in-time restore, 35 days.
```

### Every day

You work as usual. Forge does the following by itself:

- **At the start of a session**, the index is in Claude's context, so Claude knows which things exist. Stretches that an earlier session left without a capture are captured in the background.
- **On every message you send**, Forge attaches the entries your message refers to: by name or alias, and through a quick model check of the whole index, which also finds "the cluster we moved yesterday". An entry is attached once per conversation, and again after a compaction. Each attached entry says when it was last checked against a live system. An entry never checked, or checked over 30 days ago, tells Claude to check the live system before acting.
- **When a command's output names a known thing**, such as a cluster in `kubectl` output, its entry comes with the result.
- **Before each compaction, `/clear`, resume, branch or rewind**, Forge captures the conversation since the last capture into the entries. The compaction waits for it. Every new or changed fact needs a quote from the conversation that shows it, and Forge drops a fact without one, so nothing inferred or invented gets in. A fact is removed only with a quote that shows it no longer holds.
- **When you quit**, the stretch since the last capture is recorded and captured at the next start.

The pane's Knowledge section shows the entry count per type, the last capture and what it changed, anything not captured yet, and how often entries reached the conversation. Press `k`, or run `/forge capture`, to capture now, for example when you finish a piece of work.

### Review what Forge wrote

Once a day, or after a long session:

1. `/forge review` lists the captures since your last review, with the files each changed.
2. `/forge review <commit>` shows one capture's diff.
3. `/forge revert <commit>` undoes a wrong capture and rebuilds the index. You can also edit an entry by hand, then run `/forge init` to rebuild the index.
4. `/forge check` shows the hit counts: how many of your messages referred to entries, how many entries Forge attached, and how often Claude opened an entry that Forge had not attached. Those are possible misses. It also reports problems in the folder.

### When something goes wrong

- **A capture fails**: Forge retries 3 times, with a line in the transcript each time, then asks you whether to retry or to compact now and capture later. "Later" leaves a "Not captured" line in the pane until `/forge capture` or `k` captures it.
- **A fact is wrong**: revert the capture with `/forge revert`, or fix the entry by hand.
- **Two entries describe one thing**: `/forge check` names them. Merge them by hand, put the other name in `aliases`, and run `/forge init`.

### Cost and limits

- Each capture, and the check on each message you send, is a model call with your session's model. The index is sent with the prompt cache, so repeat checks cost less.
- Past 100,000 characters of entries, a capture first asks the model which entries it needs. Past 40,000 characters of index, the context gets a share of each type and Claude searches `knowledge/` for the rest.
- Entries never hold secrets: a capture masks credentials, and an entry names where a secret is kept instead of its value.
