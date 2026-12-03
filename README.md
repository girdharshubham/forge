# Forge

Forge is a knowledge layer for Claude Code.

A long session forgets. Each compaction replaces the conversation with a summary, and facts that did not seem important that day drop out. A new session starts with none of it. Forge keeps the facts about your project's world, its systems, environments, people, processes, decisions and open items, in a `knowledge/` folder in the project, one Markdown file per thing. It brings the right files into the conversation when you need them, captures new facts before each compaction, and keeps the folder in sync between your computers.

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

- `git`, for the history of `knowledge/`, review and revert, and sync. Without it, captures still work.
- SSH between your computers, only to sync between them. See [More than one computer](#more-than-one-computer).

## Option

| Option | What it sets | Default |
| --- | --- | --- |
| Time zone | The IANA time zone for the dates Forge writes in entries, such as `Europe/Berlin`. Empty uses this computer's time zone. | empty |

## Commands

Every command is `/forge` followed by a word. `/forge` alone, `/forge help`, and any word Forge does not know list them.

| Command | What it does |
| --- | --- |
| `/forge init` | Sets up `knowledge/` in the project, or rebuilds its index. |
| `/forge capture` | Captures knowledge from this conversation now. |
| `/forge check` | Shows the entries and their problems, what is not captured yet, how often entries reached the conversation, and the sync. |
| `/forge review [commit]` | Lists the captures since your last review, or shows one. |
| `/forge revert <commit>` | Undoes a capture. |
| `/forge sync` | Syncs `knowledge/` with your other computers now. |
| `/forge sync add <user>@<host>:<path> [name]` | Adds a computer to sync with. In a project with no `knowledge/` yet, copies that computer's folder, with its history. |
| `/forge sync list` | Lists the computers and how each last sync went. |
| `/forge sync remove <name>` | Stops syncing with a computer. Its copy stays as it is. |

## Set up a project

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

## Every day

You work as usual. Forge does the following by itself:

- **At the start of a session**, the index is in Claude's context, so Claude knows which things exist. Stretches that an earlier session left without a capture are captured in the background.
- **On every message you send**, Forge attaches the entries your message refers to: by name or alias, and through a quick model check of the whole index, which also finds "the cluster we moved yesterday". An entry is attached once per conversation, and again after a compaction. Each attached entry says when it was last checked against a live system. An entry never checked, or checked over 30 days ago, tells Claude to check the live system before acting.
- **When a command's output names a known thing**, such as a cluster in `kubectl` output, its entry comes with the result.
- **Before each compaction, `/clear`, resume, branch or rewind**, Forge captures the conversation since the last capture into the entries. The compaction waits for it. Every new or changed fact needs a quote from the conversation that shows it, and Forge drops a fact without one, so nothing inferred or invented gets in. A fact is removed only with a quote that shows it no longer holds.
- **When you quit**, the stretch since the last capture is recorded and captured at the next start.

Each capture writes a line in the transcript with what it changed. Run `/forge capture` to capture now, for example when you finish a piece of work, and `/forge check` to see the entries, anything not captured yet, how often entries reached the conversation, and the sync with your other computers.

## Review what Forge wrote

Once a day, or after a long session:

1. `/forge review` lists the captures since your last review, with the files each changed.
2. `/forge review <commit>` shows one capture's diff.
3. `/forge revert <commit>` undoes a wrong capture and rebuilds the index. You can also edit an entry by hand, then run `/forge init` to rebuild the index.
4. `/forge check` shows the hit counts: how many of your messages referred to entries, how many entries Forge attached, and how often Claude opened an entry that Forge had not attached. Those are possible misses. It also reports problems in the folder.

## When something goes wrong

- **A capture fails**: Forge retries 3 times, with a line in the transcript each time, then asks you whether to retry or to compact now and capture later. "Later" leaves the stretch not captured: `/forge check` lists it, and `/forge capture`, or the next session, captures it.
- **A fact is wrong**: revert the capture with `/forge revert`, or fix the entry by hand.
- **Two entries describe one thing**: `/forge check` names them. Merge them by hand, put the other name in `aliases`, and run `/forge init`.

## More than one computer

Each computer keeps its own full copy of `knowledge/`, with its own git history, and Forge keeps the copies in step. There is no server: the computers sync with each other over SSH, or through a folder they can both reach, such as a network share.

**Set up SSH once.** One computer must be able to log in to the other with a key, without a password prompt: for example the laptop into the desktop. The other direction is not needed.

1. On the computer you log in to, run an SSH server. On Ubuntu: `sudo apt install openssh-server`, then `sudo systemctl enable --now ssh`.
2. On the computer you log in from: `ssh-keygen -t ed25519` if you have no key, `ssh-copy-id <user>@<host>`, then `ssh <user>@<host>` once to accept the host key.

Forge connects with SSH in batch mode, so it never stops at a password or a host-key question. If one comes up, `/forge sync` tells you to run `ssh` by hand once.

**Add the other computer.** On the new computer, start Claude Code at the project root, where there is no `knowledge/` yet, and run:

```
/forge sync add <user>@<host>:/absolute/path/to/knowledge
```

Forge copies the folder from the other computer, with its history. On a computer that already has `knowledge/`, the same command adds the other computer as a peer and syncs once. For a shared drive, give the absolute path instead: `/forge sync add /mnt/share/project/knowledge`.

**What Forge does from then on:**

- It syncs at the start of each session, before each capture so that the capture works on the latest entries, and after each capture.
- A sync fetches and merges what the other computer has, then hands over this computer's commits on a branch of the other copy, `forge/from-<this computer>`, which the other merges at its next sync. That is why SSH in one direction is enough.
- A computer that is off or out of reach is skipped after 5 seconds. Work goes on, and the next sync catches up.
- When both computers changed the same entry, Forge does not ask you to merge text. It takes the other computer's version and runs its own captures again on top of it, from their transcripts, with the same quote check. Before it does, it records those captures as not captured yet, so an interruption loses nothing, and it keeps a ref to the old commits.
- `INDEX.md` and the other files Forge writes itself are rebuilt, never merged.
- Only a conflict with an entry you edited by hand comes to you. Forge then stops syncing with that computer and says so in `/forge sync list` and `/forge check`. Merge it by hand in `knowledge/`, then run `/forge sync`.

Not synced: stretches not captured yet, which point at this computer's transcripts, and the hit counts, which are per computer.

## Cost and limits

- Each capture, and the check on each message you send, is a model call with your session's model. The index is sent with the prompt cache, so repeat checks cost less.
- Past 100,000 characters of entries, a capture first asks the model which entries it needs. Past 40,000 characters of index, the context gets a share of each type and Claude searches `knowledge/` for the rest.
- Entries never hold secrets: a capture masks credentials, and an entry names where a secret is kept instead of its value.

## Support Forge

Forge is free. If it saves you time, you can sponsor its upkeep at https://github.com/sponsors/girdharshubham.

## License

Apache-2.0. See `LICENSE`.
