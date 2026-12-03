// The knowledge layer: the project's knowledge/ folder, its index in the context,
// and captures that turn a stretch of conversation into entries before it is lost.
import { atom, read, update } from 'claude-code'
import type { CatchHandler, EngineInterface, Hook, SessionMessage } from 'claude-code'

import type { ForgeKnowledgeStats, ForgeKnowledgeStatus, ForgePeerStatus } from '../types'

type Api = EngineInterface

export const ROOT = 'knowledge'
export const INDEX = `${ROOT}/INDEX.md`
const PENDING = `${ROOT}/.pending.json`
export const TYPES = ['systems', 'environments', 'people', 'processes', 'decisions', 'open'] as const
// The frontmatter `type` of an entry in each folder.
const TYPE_OF: Record<(typeof TYPES)[number], string> = {
  systems: 'system',
  environments: 'environment',
  people: 'person',
  processes: 'process',
  decisions: 'decision',
  open: 'open',
}
export const ATTEMPTS = 3
// How much conversation and how much existing entry text one model call carries.
export const CHUNK_CHARS = 300_000
export const ENTRIES_CHARS = 100_000
// How much of INDEX.md goes into the context of every session.
export const INDEX_CHARS = 40_000
// How much of one tool input or tool result goes into the conversation text.
const TOOL_INPUT_CHARS = 2_000
const TOOL_RESULT_CHARS = 4_000
const ENTRY_BYTES = 64 * 1024
// One $.fs read takes at most 4 MiB, so a transcript is read in pieces this size.
const READ_BYTES = 4 * 1024 * 1024
// How many entries, and how much of their text, one message or tool result brings along.
export const ATTACH_ENTRIES = 6
export const ATTACH_CHARS = 16_000
const TOOL_ATTACH_ENTRIES = 3
// An entry whose last check is older than this is marked for a live check.
const STALE_DAYS = 30
const RETRY = 'Retry the capture'
const LATER = 'Compact now, capture later'

// A bullet a capture adds or removes, and the words of the conversation that show it.
export type Evidence = { bullet: string; quote: string }
export type Change = { path: string; content: string; evidence?: Evidence[]; removals?: Evidence[] }
export type Reply = { changes: Change[]; notes: string[] }
export type Entry = { path: string; text: string; version?: number }
// A stretch of a transcript that was compacted or left without a capture, by byte range.
export type Stretch = { transcriptPath: string; fromByte: number; toByte: number; reason: string; at: string }

const NO_STATS: ForgeKnowledgeStats = { since: '', messages: 0, withEntries: 0, byName: 0, byModel: 0, fromTools: 0, opened: 0, openedAttached: 0 }
const NO_STATUS: ForgeKnowledgeStatus = { hasFolder: false, entries: 0, byType: [], pending: [], lastCapture: null, activity: '', isFailed: false, stats: NO_STATS, peers: [] }
export const knowledge = atom({ plugin: 'forge', key: 'knowledge' } as const, NO_STATUS, { shape: 'knowledge-1' })

// Where the last capture ended: the newest row then, and the transcript's size then.
// Module state, so a reload of the mod starts over from the next capture.
let markUuid: string | undefined
let markTranscript = ''
let markByte = 0
let turnsSinceCapture = 0
// The person's time zone, which Forge resolves at session start, for dates in entries.
let zone = 'UTC'
// Pending stretches whose transcript could not be read in this session, by key.
const unreadable = new Set<string>()
const stretchKey = (s: Stretch) => `${s.transcriptPath}:${s.fromByte}:${s.toByte}`
// Entries read from disk, by path, kept until their version moves.
const entryCache = new Map<string, { version: number | undefined; text: string }>()
// Entries attached since the last compaction or swap, by path and version: they are already in the context.
const attached = new Map<string, number | undefined>()
// Captures in this session run one at a time, so two never write the same entry at once.
let isLocked = false
// The last commit and sync a capture left running, so /forge capture can wait for it.
let lastBackground: Promise<unknown> = Promise.resolve()

// ---------------------------------------------------------------- pure helpers

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)} [cut ${text.length - n} characters]` : text)

/** Whether `path`, relative to knowledge/, names an entry file Forge may write. */
export function isEntryPath(path: string): boolean {
  const [folder, file, ...rest] = path.split('/')

  return rest.length === 0 && (TYPES as readonly string[]).includes(folder ?? '') && /^[a-z0-9][a-z0-9._-]*\.md$/.test(file ?? '') && !path.includes('..')
}

/** The frontmatter's `key: value` lines, or null when the text has no frontmatter. */
export function frontmatter(text: string): Record<string, string> | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text)
  if (!m) return null
  const out: Record<string, string> = {}
  for (const line of (m[1] ?? '').split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (kv) out[kv[1] ?? ''] = (kv[2] ?? '').trim()
  }

  return out
}

/** Why a change the model returned cannot be written, or null when it can. */
export function entryProblem(change: Change): string | null {
  if (!isEntryPath(change.path)) return 'not an entry path under one of the type folders'
  if (change.content.length > ENTRY_BYTES) return 'over 64 KiB'
  const fm = frontmatter(change.content)
  if (!fm) return 'no frontmatter'
  const folder = change.path.split('/')[0] as (typeof TYPES)[number]
  if (fm.type !== TYPE_OF[folder]) return `type is not ${TYPE_OF[folder]}`
  if (!fm.name) return 'no name'
  if (!fm.summary) return 'no summary'

  return null
}

/** A frontmatter list such as `[a, b]` as its items. */
export function listOf(value: string | undefined): string[] {
  return (value ?? '')
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map(x => x.trim().replace(/^["']|["']$/g, ''))
    .filter(x => x !== '')
}

/** Every name an entry answers to: its file name, its name and its aliases. */
export function namesOf(e: Entry): string[] {
  const fm = frontmatter(e.text)
  const base = (e.path.split('/')[1] ?? '').replace(/\.md$/, '')

  return [...new Set([base, fm?.name ?? '', ...listOf(fm?.aliases)].filter(n => n.length >= 3))]
}

/** INDEX.md: one line per entry, grouped by type folder. */
export function renderIndex(entries: readonly Entry[]): string {
  const lines = ['# Knowledge index', '', 'One line per entry: its file under knowledge/, then its summary. Read the file when the work touches that thing.']
  if (entries.length === 0) lines.push('', 'No entries yet.')
  for (const folder of TYPES) {
    const inFolder = entries.filter(e => e.path.startsWith(`${folder}/`)).sort((a, b) => a.path.localeCompare(b.path))
    if (inFolder.length === 0) continue
    lines.push('', `## ${folder}`)
    for (const e of inFolder) {
      const fm = frontmatter(e.text)
      const aliases = listOf(fm?.aliases)
      lines.push(`- ${e.path}: ${fm?.summary ?? ''}${aliases.length > 0 ? ` (also: ${aliases.join(', ')})` : ''}`)
    }
  }

  return `${lines.join('\n')}\n`
}

/** A conversation as plain text for the model: who said what, and each tool call and result, cut short. */
export function messagesText(rows: readonly SessionMessage[]): string {
  const out: string[] = []
  for (const m of rows) {
    if (m.text.trim() !== '') out.push(`[${m.role}] ${m.text}`)
    for (const t of m.toolUses ?? []) out.push(`[tool ${t.tool}] ${clip(JSON.stringify(t.input), TOOL_INPUT_CHARS)}`)
    for (const r of m.toolResults ?? []) out.push(`[result${r.isError ? ' error' : ''}] ${clip(r.text, TOOL_RESULT_CHARS)}`)
  }

  return out.join('\n\n')
}

type Block = { type?: string; text?: string; name?: string; input?: unknown; content?: unknown; is_error?: boolean }

const resultText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? (content as Block[]).map(b => (b.type === 'text' ? (b.text ?? '') : '')).join('\n')
      : ''

/**
 * The main conversation's rows in transcript JSONL as plain text, in the shape
 * messagesText gives. Subagent rows, compaction summaries and thinking are left out.
 */
export function transcriptText(jsonl: string): string {
  const out: string[] = []
  for (const line of jsonl.split('\n')) {
    if (line.trim() === '') continue
    let row: { type?: string; isSidechain?: boolean; isCompactSummary?: boolean; message?: { role?: string; content?: unknown } }
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if ((row.type !== 'user' && row.type !== 'assistant') || row.isSidechain || row.isCompactSummary || !row.message) continue
    const role = row.message.role ?? row.type
    const content = row.message.content
    if (typeof content === 'string') {
      if (content.trim() !== '') out.push(`[${role}] ${content}`)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const b of content as Block[]) {
      if (b.type === 'text' && (b.text ?? '').trim() !== '') out.push(`[${role}] ${b.text}`)
      else if (b.type === 'tool_use') out.push(`[tool ${b.name ?? ''}] ${clip(JSON.stringify(b.input ?? {}), TOOL_INPUT_CHARS)}`)
      else if (b.type === 'tool_result') out.push(`[result${b.is_error ? ' error' : ''}] ${clip(resultText(b.content), TOOL_RESULT_CHARS)}`)
    }
  }

  return out.join('\n\n')
}

/** The text in pieces of at most `size` characters, cut between paragraphs where it can be. */
export function chunks(text: string, size = CHUNK_CHARS): string[] {
  const out: string[] = []
  let rest = text
  while (rest.length > size) {
    const cut = rest.lastIndexOf('\n\n', size)
    const at = cut > size / 2 ? cut : size
    out.push(rest.slice(0, at))
    rest = rest.slice(at).replace(/^\n+/, '')
  }
  if (rest.trim() !== '') out.push(rest)

  return out
}

/** The entries the selection call named, in its order, while they fit in `budget` characters. */
export function pickEntries(entries: readonly Entry[], paths: readonly string[], budget = ENTRIES_CHARS): Entry[] {
  const byPath = new Map(entries.map(e => [e.path, e]))
  const shown: Entry[] = []
  let used = 0
  for (const path of new Set(paths)) {
    const e = byPath.get(path)
    if (!e) continue
    if (used + e.text.length > budget) break
    shown.push(e)
    used += e.text.length
  }

  return shown
}

/**
 * INDEX.md cut to `budget` characters for the context: each type keeps the same
 * share of its lines, and a line per type says how many more INDEX.md lists.
 */
export function capIndex(index: string, budget = INDEX_CHARS): string {
  if (index.length <= budget) return index
  const parts = index.split(/\n(?=## )/)
  const head = parts[0] ?? ''
  const sections = parts.slice(1).map(p => {
    const [title = '', ...lines] = p.split('\n')
    return { title, lines: lines.filter(l => l.trim() !== '') }
  })
  const total = sections.reduce((n, sec) => n + sec.lines.reduce((m, l) => m + l.length + 1, 0), 0)
  // Room for the head, the titles and a closing line per type.
  const room = Math.max(0, budget - head.length - sections.length * 120)
  const share = total === 0 ? 0 : room / total
  const out = [head.trimEnd()]
  for (const sec of sections) {
    const limit = share * sec.lines.reduce((m, l) => m + l.length + 1, 0)
    const kept: string[] = []
    let used = 0
    for (const line of sec.lines) {
      if (used + line.length + 1 > limit) break
      kept.push(line)
      used += line.length + 1
    }
    out.push('', sec.title, ...kept)
    const rest = sec.lines.length - kept.length
    if (rest > 0) out.push(`- ${rest} more in this type: see knowledge/INDEX.md.`)
  }

  return `${out.join('\n')}\n`
}

/** The entries one model call shows: all of them while they fit, else those the conversation names. */
export function entriesFor(entries: readonly Entry[], conversation: string): Entry[] {
  const total = entries.reduce((n, e) => n + e.text.length, 0)
  if (total <= ENTRIES_CHARS) return [...entries]
  const said = conversation.toLowerCase()
  const shown: Entry[] = []
  let used = 0
  for (const e of entries) {
    const base = (e.path.split('/')[1] ?? '').replace(/\.md$/, '').toLowerCase()
    const name = (frontmatter(e.text)?.name ?? '').toLowerCase()
    if (!(said.includes(base) || (name !== '' && said.includes(name)))) continue
    if (used + e.text.length > ENTRIES_CHARS) break
    shown.push(e)
    used += e.text.length
  }

  return shown
}

export const SYSTEM = `You keep a project's knowledge folder up to date from a stretch of a working conversation.

The folder holds one Markdown file per thing, in one of these folders:
- systems/: things that exist: servers, clusters, databases, services, accounts. type: system
- environments/: dev, staging, prod and how they differ. type: environment
- people/: people and roles: who owns, approves or answers what. type: person
- processes/: how things are done: releases, access requests, migrations, runbooks. type: process
- decisions/: what was chosen, when, by whom and why. type: decision
- open/: open items: what is pending, on whom, and by when. type: open

A file is named after its thing, in lower case with hyphens, such as systems/orders-db.md, and reads:

---
type: system
name: orders-db
summary: one line that says what the thing is
aliases: [other names people use for it]
links: [environments/prod, people/dba-on-call]
source: where the facts came from, such as the session date or the command that showed them
verified: YYYY-MM-DD
---

- One fact per bullet.

Rules:
- Every bullet you add or reword needs evidence: the bullet exactly as you wrote it, and a quote of at least three words copied word for word from the conversation that shows it. A bullet without such a quote is dropped.
- To remove a bullet from an existing file, list it under removals with a quote that shows it no longer holds. A bullet removed without one is kept.
- When the conversation calls a known thing by another name, add that name to its aliases, word for word.
- One file per thing. A fact goes in its thing's file, never in a dated log.
- Record only facts the conversation states or shows. Do not guess.
- Set verified to today's date only when the conversation checked the fact against the live system, such as with a command's output. Otherwise keep the existing value, or leave it empty in a new file.
- Never write a secret, password, token, key, or personal data such as a phone number or a home address. Name where a secret is kept instead.
- To change an existing file, return its whole new text and keep its facts that still hold.
- Return only files that change. Return no changes when the stretch holds no lasting facts about the project's world.
- links names other files by their path without .md.`

export const SELECT_SYSTEM = `You pick, from a project's knowledge index, the files a stretch of conversation may add to or change.

List the path of every file whose thing the conversation talks about, by any name, most relevant first. Include files that new facts may contradict. List no path that is not in the index. When the conversation touches no file in the index, list none.`

export const SELECT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['paths'],
  properties: { paths: { type: 'array', items: { type: 'string' } } },
}

/** The user message of the selection call. */
export function selectPrompt(index: string, conversation: string): string {
  return ['The index:', index, '', '<conversation>', conversation, '</conversation>', '', 'Answer with JSON only: {"paths":["systems/orders-db.md"]}. Paths are as the index lists them.'].join('\n')
}

/** The selection call's paths; throws when the reply is not that shape. */
export function parseSelect(text: string): string[] {
  const body = text.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')
  const data = JSON.parse(body) as { paths?: unknown }
  if (!Array.isArray(data.paths)) throw new Error('the reply is not {paths}')

  return data.paths.filter((p): p is string => typeof p === 'string')
}

/** What /forge check reports about the entries and the index, in plain lines. */
export function checkReport(entries: readonly Entry[], index: string): string[] {
  const indexLength = index.length
  const total = entries.reduce((n, e) => n + e.text.length, 0)
  const lines = [
    `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}, ${total} characters.`,
    total > ENTRIES_CHARS
      ? `Over ${ENTRIES_CHARS} characters: each capture first asks the model which entries it needs.`
      : `Each capture sees every entry, up to ${ENTRIES_CHARS} characters.`,
    indexLength > INDEX_CHARS
      ? `INDEX.md is ${indexLength} characters. Sessions load ${INDEX_CHARS} of them, a share of each type, and read the file for the rest.`
      : `INDEX.md is ${indexLength} characters. Sessions load all of it.`,
  ]
  // INDEX.md is generated, so an entry it does not list means it is out of date.
  const listed = new Set([...index.matchAll(/^- ([a-z]+\/[^:\s]+\.md):/gm)].map(m => m[1]))
  const unlisted = entries.filter(e => !listed.has(e.path)).length
  if (unlisted > 0) lines.push(`INDEX.md does not list ${unlisted} of ${entries.length} entries. Run /forge init to rebuild it.`)
  const problems: string[] = []
  for (const e of entries) {
    const problem = entryProblem({ path: e.path, content: e.text })
    if (problem) problems.push(`${e.path}: ${problem}`)
  }
  const byName = new Map<string, string[]>()
  for (const e of entries) {
    const name = (frontmatter(e.text)?.name ?? '').toLowerCase()
    if (name !== '') byName.set(name, [...(byName.get(name) ?? []), e.path])
  }
  for (const [name, paths] of byName) if (paths.length > 1) problems.push(`${name}: one name in ${paths.join(' and ')}`)
  lines.push(...(problems.length === 0 ? ['No problems found.'] : [`${problems.length} ${problems.length === 1 ? 'problem' : 'problems'}:`, ...problems.map(p => `- ${p}`)]))

  return lines
}

// The rules for entries, for whoever writes one by hand.
export const README = `# Knowledge

What is known about this project's world, one Markdown file per thing. Forge adds to it before each compaction and on /forge capture. You can edit it by hand.

## Folders

| Folder | type | What goes in it |
| --- | --- | --- |
| systems/ | system | Things that exist: servers, clusters, databases, services, accounts. |
| environments/ | environment | Dev, staging, prod and how they differ. |
| people/ | person | People and roles: who owns, approves or answers what. |
| processes/ | process | How things are done: releases, access requests, migrations, runbooks. |
| decisions/ | decision | What was chosen, when, by whom and why. |
| open/ | open | Open items: what is pending, on whom, and by when. |

## An entry

\`\`\`markdown
---
type: system
name: orders-db
summary: one line that says what the thing is
aliases: [other names people use for it]
links: [environments/prod, people/dba-on-call]
source: where the facts came from, such as a session date, a doc or a command
verified: YYYY-MM-DD
---

- One fact per bullet.
\`\`\`

## Rules

- One file per thing, named after it in lower case with hyphens. A fact goes in its thing's file, never in a dated log.
- type must match the folder. Forge skips a capture's change to a file whose type does not.
- aliases lists the other names people use for the thing, such as a short name, a hostname or a chart name. Forge matches them in your messages and in command output.
- verified is the date a fact was last checked against the live system. Leave it empty until then.
- No secrets, tokens or personal data such as a phone number. Name where a secret is kept instead.
- INDEX.md is rebuilt from the frontmatter after each capture. Do not edit it by hand.
- After editing by hand, run /forge check.
`

const EVIDENCE = {
  type: 'object',
  additionalProperties: false,
  required: ['bullet', 'quote'],
  properties: { bullet: { type: 'string' }, quote: { type: 'string' } },
}

export const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['changes', 'notes'],
  properties: {
    changes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'content', 'evidence', 'removals'],
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
          evidence: { type: 'array', items: EVIDENCE },
          removals: { type: 'array', items: EVIDENCE },
        },
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
  },
}

/** The user message of one capture call. */
export function capturePrompt(today: string, index: string, shown: readonly Entry[], conversation: string): string {
  const files = shown.length === 0 ? '(none)' : shown.map(e => `=== ${e.path}\n${e.text}`).join('\n\n')

  return [
    `Today is ${today}.`,
    '',
    'The current index:',
    index.trim() === '' ? '(empty)' : index,
    '',
    'The current text of the files you may change. A file that exists but is not shown here must not be returned.',
    files,
    '',
    '<conversation>',
    conversation,
    '</conversation>',
    '',
    'Answer with JSON only, in this shape: {"changes":[{"path":"systems/orders-db.md","content":"...","evidence":[{"bullet":"Runs PostgreSQL 16.","quote":"orders-db runs PostgreSQL 16"}],"removals":[]}],"notes":["added systems/orders-db.md: what it is"]}.',
    'path is relative to the knowledge folder. Each note is one short line that says what changed in which file.',
  ].join('\n')
}

/** The model's reply as changes and notes; throws when it is not that shape. */
export function parseReply(text: string): Reply {
  const body = text.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')
  const data = JSON.parse(body) as Partial<Reply>
  if (!Array.isArray(data.changes) || !Array.isArray(data.notes)) throw new Error('the reply is not {changes, notes}')
  const evidenceOf = (list: unknown): Evidence[] =>
    Array.isArray(list) ? list.filter((x): x is Evidence => typeof x?.bullet === 'string' && typeof x?.quote === 'string') : []
  const changes = data.changes
    .filter(c => typeof c?.path === 'string' && typeof c?.content === 'string')
    .map(c => ({ path: c.path, content: c.content, evidence: evidenceOf(c.evidence), removals: evidenceOf(c.removals) }))
  const notes = data.notes.filter((n): n is string => typeof n === 'string')

  return { changes, notes }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

// Text compared for grounding: case, quote marks, dashes and runs of space do not count.
const norm = (text: string) =>
  text
    .toLowerCase()
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()

const bulletText = (line: string) => /^\s*- (.+)$/.exec(line)?.[1]?.trim()

/**
 * A change with every fact checked against the conversation: an added or
 * reworded bullet stays only with a quote found word for word in it, a removed
 * bullet goes only with one, and a new alias stays only if the conversation
 * uses it. Returns the text to write, or null when nothing is left to change.
 */
export function groundChange(before: string | undefined, change: Change, conversation: string): { content: string | null; notes: string[] } {
  const said = norm(conversation)
  const isQuoted = (q: string) => norm(q).split(' ').length >= 3 && said.includes(norm(q))
  const shown = new Set((change.evidence ?? []).filter(ev => isQuoted(ev.quote)).map(ev => norm(ev.bullet)))
  const gone = new Set((change.removals ?? []).filter(ev => isQuoted(ev.quote)).map(ev => norm(ev.bullet)))
  const oldLines = (before ?? '').split('\n')
  const oldBullets = oldLines.map(bulletText).filter((b): b is string => b !== undefined)
  const oldSet = new Set(oldBullets.map(norm))
  const notes: string[] = []
  const short = (b: string) => (b.length > 80 ? `${b.slice(0, 79)}…` : b)

  const lines: string[] = []
  const newSet = new Set<string>()
  for (const line of change.content.split('\n')) {
    const b = bulletText(line)
    if (b !== undefined && !oldSet.has(norm(b)) && !shown.has(norm(b))) {
      notes.push(`dropped a fact with no quote in ${change.path}: ${short(b)}`)
      continue
    }
    if (b !== undefined) newSet.add(norm(b))
    lines.push(line)
  }
  // Bullets the change took out without a quote that shows they no longer hold.
  for (const b of oldBullets) {
    if (newSet.has(norm(b)) || gone.has(norm(b))) continue
    notes.push(`kept a fact the capture removed with no quote in ${change.path}: ${short(b)}`)
    while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop()
    lines.push(`- ${b}`)
  }
  let content = `${lines.join('\n').replace(/\n*$/, '')}\n`

  // Aliases: one the entry did not have stays only if the conversation uses it.
  const oldAliases = new Set(listOf(frontmatter(before ?? '')?.aliases).map(norm))
  const aliases = listOf(frontmatter(content)?.aliases)
  const keptAliases = aliases.filter(a => oldAliases.has(norm(a)) || said.includes(norm(a)))
  if (keptAliases.length !== aliases.length) {
    for (const a of aliases.filter(x => !keptAliases.includes(x))) notes.push(`dropped an alias the conversation does not use in ${change.path}: ${a}`)
    content = content.replace(/^aliases:.*$/m, `aliases: [${keptAliases.join(', ')}]`)
  }

  const hasFacts = lines.some(l => bulletText(l) !== undefined)
  if (before === undefined && !hasFacts) return { content: null, notes: [...notes, `skipped ${change.path}: no fact had a quote`] }
  if (before !== undefined && norm(before) === norm(content)) return { content: null, notes }

  return { content, notes }
}

/** The entries whose name or alias `text` contains as a whole word, in entry order. */
export function nameMatches(entries: readonly Entry[], text: string): Entry[] {
  const low = text.toLowerCase()
  // Before a name, a hyphen means a longer name. After it, one is a suffix such
  // as a pod's (billing-api-7f), while a letter or digit is (cluster-1 in cluster-11).
  const isBefore = (c: string | undefined) => c !== undefined && /[\w-]/.test(c)
  const isAfter = (c: string | undefined) => c !== undefined && /\w/.test(c)
  const has = (name: string) => {
    const n = name.toLowerCase()
    for (let at = low.indexOf(n); at >= 0; at = low.indexOf(n, at + 1)) {
      if (!isBefore(low[at - 1]) && !isAfter(low[at + n.length])) return true
    }

    return false
  }

  return entries.filter(e => namesOf(e).some(has))
}

/** How far to trust an entry: its last live check, or that it has none. */
export function trustOf(text: string, today: string): string {
  const verified = frontmatter(text)?.verified ?? ''
  const at = Date.parse(verified)
  if (verified === '' || Number.isNaN(at)) return 'never checked against a live system: check before you act on it'
  const days = Math.floor((Date.parse(today) - at) / 86_400_000)

  return days > STALE_DAYS ? `checked ${verified}, ${days} days ago: check the live system before you act on it` : `checked ${verified}`
}

/** The context block that brings entries along with a message or a tool result. */
export function attachBlock(entries: readonly Entry[], today: string, why: string): string {
  return [
    `Forge attached these entries from knowledge/ because ${why}. Use them over memory or a summary. Where an entry is marked unchecked or old, check the live system before you act on it.`,
    ...entries.map(e => `\n=== knowledge/${e.path} (${trustOf(e.text, today)})\n${e.text.trimEnd()}`),
  ].join('\n')
}

export const TURN_SYSTEM = `You pick, from a project's knowledge index, the entries a new message refers to: by name, by another name, by description, or through the recent messages ("it", "that cluster", "the outage"). Include an entry whose facts the reply will likely need. List at most 8 paths, most relevant first, only paths in the index. List none when the message does not touch the project's world.`

// ---------------------------------------------------------------- the folder

async function hasFolder($: Api): Promise<boolean> {
  return $.fs.stat(INDEX).then(
    s => s.kind === 'file',
    () => false,
  )
}

// Every entry; a file whose version has not moved comes from the cache.
async function readEntries($: Api): Promise<Entry[]> {
  const out: Entry[] = []
  const seen = new Set<string>()
  for (const folder of TYPES) {
    const listed = await $.fs.list(`${ROOT}/${folder}`).catch(() => [])
    for (const f of listed) {
      if (f.kind !== 'file' || !f.name.endsWith('.md')) continue
      const path = `${folder}/${f.name}`
      seen.add(path)
      const stat = await $.fs.stat(`${ROOT}/${path}`)
      const cached = entryCache.get(path)
      if (cached && stat.version !== undefined && cached.version === stat.version) {
        out.push({ path, text: cached.text, version: stat.version })
        continue
      }
      const read = await $.fs.read(`${ROOT}/${path}`)
      const text = typeof read === 'string' ? read : ''
      entryCache.set(path, { version: stat.version, text })
      out.push({ path, text, version: stat.version })
    }
  }
  for (const path of [...entryCache.keys()]) if (!seen.has(path)) entryCache.delete(path)

  return out
}

async function readPending($: Api): Promise<{ stretches: Stretch[]; version: number }> {
  const stat = await $.fs.stat(PENDING).catch(() => undefined)
  if (!stat) return { stretches: [], version: 0 }
  const text = await $.fs.read(PENDING).catch(() => '')
  try {
    const data = JSON.parse(typeof text === 'string' ? text : '') as { stretches?: Stretch[] }

    return { stretches: data.stretches ?? [], version: stat.version ?? 0 }
  } catch {
    return { stretches: [], version: stat.version ?? 0 }
  }
}

// Changes the pending list with `edit`, conditional on its version: a second
// try reads it again when another write came between.
async function editPending($: Api, edit: (s: Stretch[]) => Stretch[]): Promise<void> {
  for (let i = 0; i < 2; i++) {
    const { stretches, version } = await readPending($)
    const r = await $.fs.write(PENDING, `${JSON.stringify({ stretches: edit(stretches) }, null, 2)}\n`, { ifVersion: version })
    if (r.isSet) return
  }
  throw new Error('the pending list changed twice while Forge wrote it')
}

async function refreshStatus($: Api): Promise<void> {
  const isThere = await hasFolder($)
  const entries = isThere ? await readEntries($) : []
  const byType = TYPES.map(type => ({ type, count: entries.filter(e => e.path.startsWith(`${type}/`)).length })).filter(t => t.count > 0)
  const pending = isThere ? (await readPending($)).stretches.map(s => ({ reason: s.reason, atMs: Date.parse(s.at), isUnreadable: unreadable.has(stretchKey(s)) })) : []
  const stats = ((await $.store.get(await statsKey($)).catch(() => undefined)) as ForgeKnowledgeStats | undefined) ?? NO_STATS
  await update($, knowledge, s => ({ ...s, hasFolder: isThere, entries: entries.length, byType, pending, stats }))
}

// What the pane says a capture is doing: empty when idle.
async function setActivity($: Api, activity: string, isFailed = false): Promise<void> {
  await update($, knowledge, s => ({ ...s, activity, isFailed }))
}

/** `/forge init`: the folder layout and an empty index; files that exist stay as they are. */
export async function initKnowledge($: Api): Promise<string> {
  const files: [string, string][] = [
    [INDEX, renderIndex([])],
    [`${ROOT}/.gitignore`, '.pending.json\n'],
    [`${ROOT}/README.md`, README],
    ...TYPES.map((t): [string, string] => [`${ROOT}/${t}/.gitkeep`, '']),
  ]
  const made: string[] = []
  for (const [path, text] of files) {
    const r = await $.fs.write(path, text, { ifVersion: 0 })
    if (r.isSet) made.push(path)
  }
  // The next busy-path check looks at the folder again.
  folderCheck = { atMs: 0, isThere: false }
  // INDEX.md is generated: a run over entries written by hand rebuilds it.
  const entries = await readEntries($)
  const index = renderIndex(entries)
  const before = await $.fs.read(INDEX).catch(() => '')
  const isRebuilt = !made.includes(INDEX) && before !== index
  if (isRebuilt) await $.fs.write(INDEX, index)
  await refreshStatus($)
  const lines = [
    made.length > 0
      ? `Forge: created ${made.join(', ')}. The index loads at the start of each session and after each compaction or /clear.`
      : isRebuilt
        ? 'Forge: knowledge/ is already set up.'
        : 'Forge: knowledge/ is already set up. No file changed.',
  ]
  if (isRebuilt) lines.push(`Rebuilt ${INDEX} from ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}.`)
  const state = await repoState($)
  if (state === 'none') {
    const r = await git($, ['init', '-q'])
    if (r && r.exitCode === 0) {
      await commitKnowledge($, 'chore: set up knowledge')
      lines.push('Started a git repository in knowledge/. Each capture is committed there, so you can review and revert it.')
    } else lines.push(`Could not start a git repository in knowledge/: ${(r?.stderr ?? 'git did not run').trim().split('\n')[0]}.`)
  } else if (state === 'own') {
    if (made.length > 0 || isRebuilt) await commitKnowledge($, 'chore: update the knowledge layout and index')
    lines.push('knowledge/ is its own git repository. Each capture is committed there.')
  } else if (state === 'parent') lines.push('knowledge/ is inside another git repository, so Forge does not commit captures. Commit them with that repository.')
  else lines.push('git was not found, so captures are not committed.')

  return lines.join('\n')
}

/** `/forge check`: problems in the entries, their size against the limits, and the repository. */
export async function checkKnowledge($: Api): Promise<string> {
  if (!(await hasFolder($))) return 'Forge: this project has no knowledge/ folder. Run /forge init first.'
  const index = await $.fs.read(INDEX).catch(() => '')
  const lines = checkReport(await readEntries($), typeof index === 'string' ? index : '')
  const stats = (await $.store.get(await statsKey($))) as ForgeKnowledgeStats | undefined
  lines.push(...statsLines(stats ?? NO_STATS))
  lines.push(...(await peerLines($)))
  const state = await repoState($)
  lines.push(
    state === 'own'
      ? 'Captures are committed in knowledge/.'
      : state === 'parent'
        ? 'knowledge/ is inside another repository. Forge does not commit captures.'
        : 'knowledge/ is not in a git repository. Run /forge init to start one.',
  )

  return `Forge: ${lines.join('\n')}`
}

// ---------------------------------------------------------------- capture

async function today($: Api): Promise<string> {
  const now = new Date(await $.clock.now())
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

// Rebuilds INDEX.md from the entries' own frontmatter.
async function writeIndex($: Api): Promise<void> {
  await $.fs.write(INDEX, renderIndex(await readEntries($)))
}

// The entries one capture call sees: all while they fit, else those a first,
// low-effort call picks from the index. Where that call fails, those the
// conversation names.
async function chooseEntries($: Api, model: string, index: string, piece: string, entries: readonly Entry[], notes: string[]): Promise<Entry[]> {
  if (entries.reduce((n, e) => n + e.text.length, 0) <= ENTRIES_CHARS) return [...entries]
  const r = await $.model.complete({ model, effort: 'low', system: SELECT_SYSTEM, prompt: selectPrompt(index, piece), schema: SELECT_SCHEMA, maxTokens: 4_000 })
  if (r.isAnswered) {
    try {
      return pickEntries(entries, parseSelect(r.text))
    } catch {
      // A reply of the wrong shape falls through to the name match.
    }
  }
  notes.push('picked entries by name, because the selection call failed')

  return entriesFor(entries, piece)
}

// ---------------------------------------------------------------- git

let hasWarnedGit = false

// Runs git in knowledge/; null where git could not run at all.
async function git($: Api, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string } | null> {
  const cwd = await $.session.cwd().catch(() => undefined)
  if (cwd === undefined) return null

  return $.process.run(['git', '-C', ROOT, ...args], { cwd, timeoutMs: 20_000 }).catch(() => null)
}

// Whether knowledge/ is its own repository, inside another one, in none, or git is missing.
async function repoState($: Api): Promise<'own' | 'parent' | 'none' | 'no-git'> {
  const r = await git($, ['rev-parse', '--show-prefix'])
  if (!r) return 'no-git'
  if (r.exitCode !== 0) return 'none'

  return r.stdout.trim() === '' ? 'own' : 'parent'
}

// Commits everything in knowledge/ when it is its own repository. A failure is
// logged once a session and never stops a capture.
async function commitKnowledge($: Api, subject: string, stretch?: Stretch): Promise<void> {
  if ((await repoState($)) !== 'own') return
  const fail = (what: string, r: { stderr: string } | null) => {
    if (hasWarnedGit) return
    hasWarnedGit = true
    $.ui.log(`Forge: could not ${what} in knowledge/: ${(r?.stderr ?? 'git did not run').trim().split('\n')[0]}. Captures go on without commits.`)
  }
  const add = await git($, ['add', '-A'])
  if (!add || add.exitCode !== 0) return fail('stage the capture', add)
  const staged = await git($, ['diff', '--cached', '--quiet'])
  if (!staged || staged.exitCode === 0) return
  // A capture names the transcript stretch it came from, so a sync can run it again.
  const trailer = stretch ? ['-m', stretchTrailer(stretch)] : []
  const commit = await git($, ['commit', '-q', '-m', subject, ...trailer])
  if (!commit || commit.exitCode !== 0) fail('commit the capture', commit)
}

// Queues a commit behind the captures, so a compaction never waits for git.
function queueCommit($: Api, subject: string, stretch?: Stretch): void {
  // The commit, then the new commit to the peers, under the lock but not awaited.
  lastBackground = locked($, async () => {
    await commitKnowledge($, subject, stretch)
    await syncAll($, { fetch: false, isAuto: true })
  }).catch(() => undefined)
  // A headless run waits for it at exit; an interactive one is not held up.
  try {
    $.session.waitUntil(lastBackground, { label: 'forge commit and sync' })
  } catch {
    // Where the host has no such wait, the next capture commits this one's files.
  }
}

// Waits a moment inside a $ call: a hook's budget counts its own code, not a
// $ call in flight, so waiting for the lock costs no budget.
async function pause($: Api): Promise<boolean> {
  const r = await $.process.run(['sleep', '0.2'], { timeoutMs: 5_000 }).catch(() => null)
  if (r) return true

  return $.clock.sleep(200).then(
    () => true,
    () => false,
  )
}

// Runs `work` alone: captures, commits and syncs never run beside each other.
async function locked<T>($: Api, work: () => Promise<T>): Promise<T> {
  // Where no wait works at all, going on unlocked beats waiting forever.
  while (isLocked) if (!(await pause($))) break
  isLocked = true
  try {
    return await work()
  } finally {
    isLocked = false
  }
}

// One capture of `conversation`: a model call per piece, each change checked,
// masked and written only while its file stands as the call saw it. Throws on
// any failure, so the caller can retry the whole capture.
async function captureOnce($: Api, conversation: string): Promise<string[]> {
  const notes: string[] = []
  const date = await today($)
  const model = await $.session.model()
  for (const piece of chunks(conversation)) {
    const entries = await readEntries($)
    const index = await $.fs.read(INDEX).catch(() => '')
    const shown = await chooseEntries($, model, typeof index === 'string' ? index : '', piece, entries, notes)
    const r = await $.model.complete({
      model,
      system: SYSTEM,
      prompt: capturePrompt(date, typeof index === 'string' ? index : '', shown, piece),
      schema: SCHEMA,
      maxTokens: 32_000,
    })
    if (!r.isAnswered) {
      const why = r as { reason?: string; status?: number }
      throw new Error(`the model did not answer (${why.reason ?? 'no reason'}${why.status ? ` ${why.status}` : ''})`)
    }
    const reply = parseReply(r.text)
    const byPath = new Map(entries.map(e => [e.path, e]))
    const isShown = new Set(shown.map(e => e.path))
    for (const change of reply.changes) {
      const problem = entryProblem(change)
      if (problem) {
        notes.push(`skipped ${change.path}: ${problem}`)
        continue
      }
      const before = byPath.get(change.path)
      if (before && !isShown.has(change.path)) {
        notes.push(`skipped ${change.path}: the capture did not see its current text`)
        continue
      }
      const grounded = groundChange(before?.text, change, piece)
      notes.push(...grounded.notes)
      if (grounded.content === null) continue
      const masked = await $.session.redact(grounded.content)
      if (masked !== grounded.content) notes.push(`masked a credential in ${change.path}`)
      const path = `${ROOT}/${change.path}`
      if (before && before.version === undefined) await $.fs.write(path, masked)
      else {
        const w = await $.fs.write(path, masked, { ifVersion: before?.version ?? 0 })
        if (!w.isSet) throw new Error(`${change.path} changed while the capture ran`)
      }
    }
    notes.push(...reply.notes)
  }
  await writeIndex($)

  return notes
}

/**
 * Captures `conversation`, retrying up to ATTEMPTS times with a notice for each
 * failure. Then, where `canAsk`, asks whether to retry or go on without it.
 * Resolves `captured`, or `pending` when the stretch is left for later.
 */
export async function captureWithRetries($: Api, conversation: string, where: string, canAsk: boolean, stretch?: Stretch): Promise<{ outcome: 'captured' | 'pending'; notes: string[] }> {
  if (conversation.trim() === '') return { outcome: 'captured', notes: [] }
  // The capture works on the latest entries: what the peers have is merged first.
  await locked($, () => syncAll($, { push: false, isAuto: true })).catch(() => undefined)
  for (;;) {
    for (let n = 1; n <= ATTEMPTS; n++) {
      await setActivity($, `Capturing ${where}, attempt ${n} of ${ATTEMPTS}.`)
      try {
        const notes = await locked($, () => captureOnce($, conversation))
        $.ui.log(`Forge: captured knowledge ${where}. ${notes.length === 0 ? 'Nothing changed.' : notes.join('; ')}`)
        const atMs = await $.clock.now()
        await update($, knowledge, s => ({ ...s, lastCapture: { atMs, notes } }))
        await setActivity($, '')
        await refreshStatus($)
        queueCommit($, `chore: capture knowledge ${where}`, stretch)

        return { outcome: 'captured', notes }
      } catch (err) {
        $.ui.log(`Forge: the knowledge capture ${where} failed, attempt ${n} of ${ATTEMPTS}: ${message(err)}.${n < ATTEMPTS ? ' Retrying.' : ''}`)
      }
    }
    await setActivity($, `The capture ${where} failed ${ATTEMPTS} times.`, true)
    if (!canAsk) return { outcome: 'pending', notes: [] }
    // No one to ask (a -p run) or a dismissed question means the compaction goes ahead.
    const answer = await $.ui
      .ask(`Forge could not capture knowledge ${where} after ${ATTEMPTS} attempts. Retry, or go ahead and capture this stretch later with /forge capture?`, [RETRY, LATER])
      .catch(() => LATER)
    if (answer !== RETRY) return { outcome: 'pending', notes: [] }
  }
}

// Remembers where this capture ended, so the next one starts after it.
async function setMark($: Api): Promise<void> {
  const last = await $.session.messages({ last: 1 }).catch(() => undefined)
  if (Array.isArray(last)) markUuid = (last.at(-1) as { uuid?: string } | undefined)?.uuid ?? markUuid
  const { transcriptPath } = await $.session.info()
  markTranscript = transcriptPath
  markByte = await $.fs.stat(transcriptPath).then(
    s => s.size,
    () => 0,
  )
  turnsSinceCapture = 0
}

// The main conversation since the last capture; `fallback` where that cannot be read.
async function sinceMark($: Api, fallback?: readonly SessionMessage[]): Promise<readonly SessionMessage[]> {
  if (markUuid !== undefined) {
    const after = await $.session.messages({ after: markUuid }).catch(() => undefined)
    if (Array.isArray(after)) return after
  }
  if (fallback) return fallback
  const all = await $.session.messages().catch(() => undefined)

  return Array.isArray(all) ? all : []
}

// Records the transcript since the last capture as pending, and moves the mark past it.
async function pend($: Api, reason: string): Promise<void> {
  const { transcriptPath } = await $.session.info()
  const size = await $.fs.stat(transcriptPath).then(
    s => s.size,
    () => 0,
  )
  const fromByte = markTranscript === transcriptPath ? markByte : 0
  if (size > fromByte) {
    const at = new Date(await $.clock.now()).toISOString()
    await editPending($, s => [...s, { transcriptPath, fromByte, toByte: size, reason, at }])
  }
  markTranscript = transcriptPath
  markByte = size
  turnsSinceCapture = 0
  await refreshStatus($)
}

async function readStretch($: Api, s: Stretch): Promise<string> {
  let jsonl = ''
  for (let at = s.fromByte; at < s.toByte; at += READ_BYTES) {
    const piece = await $.fs.read(s.transcriptPath, { offset: at, length: Math.min(READ_BYTES, s.toByte - at) })
    jsonl += typeof piece === 'string' ? piece : ''
  }
  // A range that starts inside a line drops that line's end.
  if (s.fromByte > 0) jsonl = jsonl.slice(jsonl.indexOf('\n') + 1)

  return transcriptText(jsonl)
}

/** Captures each pending stretch from its transcript; one that fails stays pending. */
export async function capturePending($: Api): Promise<string[]> {
  const { stretches } = await readPending($)
  const out: string[] = []
  for (const s of stretches) {
    const text = await readStretch($, s).catch(() => undefined)
    if (text === undefined) {
      // A transcript Claude Code has since deleted: the stretch stays pending and the pane says why.
      out.push(`could not read the transcript for the stretch from ${s.at}`)
      unreadable.add(stretchKey(s))
      continue
    }
    const { outcome, notes } = await captureWithRetries($, text, `from the stretch left at ${s.at}`, false, s)
    if (outcome === 'captured') {
      await editPending($, all => all.filter(x => !(x.transcriptPath === s.transcriptPath && x.fromByte === s.fromByte && x.toByte === s.toByte)))
      out.push(...notes)
    } else out.push(`the stretch from ${s.at} is still pending`)
  }
  await refreshStatus($)

  return out
}

// ---------------------------------------------------------------- hooks

/** Called from Forge's session.start hook with its time zone: the command, the mark and the pane's status. */
export async function startKnowledge($: Api, timeZone: string): Promise<void> {
  zone = timeZone
  attached.clear()
  if (!(await hasFolder($))) return
  await setMark($).catch(() => undefined)
  await refreshStatus($)
  // What the peers have comes first, then stretches an earlier session left, both in the background.
  void locked($, () => syncAll($, { isAuto: true }))
    .catch(() => undefined)
    .then(() => capturePending($))
    .catch(() => undefined)
}

const CONTEXT_RULES =
  'This project keeps what is known about its world in knowledge/, one file per thing. Before you answer about, or act on, anything the index lists, read its file, unless Forge already attached it. For a name the index does not list, search knowledge/ with Grep before you assume nothing is known. An entry with no recent verified date is a stated fact: check the live system before you act on it.'

export const onPromptContext: Hook<'prompt.context'> = async ($, e, next) => {
  const r = await next(e)
  const index = await $.fs.read(INDEX).catch(() => '')
  if (typeof index !== 'string' || index.trim() === '') return r
  const shown = capIndex(index)
  const lead =
    shown === index
      ? `${CONTEXT_RULES} The index below lists every entry.\n\n`
      : `${CONTEXT_RULES} The index below is cut to fit; knowledge/INDEX.md lists every entry.\n\n`

  return { blocks: [...r.blocks, { name: 'forgeKnowledge', text: lead + shown }] }
}

export const onTurnComplete: Hook<'turn.complete'> = async ($, e, next) => {
  if (e.agentId === undefined) turnsSinceCapture += 1

  return next(e)
}

export const onCompact: Hook<'session.compact'> = async ($, e, next) => {
  if (e.trigger === 'precompute' || e.agentId !== undefined || !(await hasFolder($))) return next(e)
  const rows = await sinceMark($, e.messages)
  const { outcome } = await captureWithRetries($, messagesText(rows), 'before this compaction', true, await liveStretch($))
  if (outcome === 'captured') await setMark($)
  else await pend($, 'compacted without a capture')
  const r = await next(e)
  // The summary and the kept rows are already captured, and attached entries are summarised away.
  if (r.skip === undefined) {
    await setMark($)
    attached.clear()
  }

  return r
}

// A capture hook that throws or overruns lets the compaction go ahead, and leaves the stretch pending.
export const onCompactFailed: CatchHandler<Hook<'session.compact'>> = async ($, e, next) => {
  $.ui.log(`Forge: the knowledge capture before this compaction failed (${next.error.kind}). The stretch is pending.`)
  await pend($, 'compacted after a failed capture').catch(() => undefined)

  return next(e)
}

export const onLoad: Hook<'session.load'> = async ($, e, next) => {
  if (await hasFolder($)) {
    const rows = await sinceMark($)
    const { outcome } = await captureWithRetries($, messagesText(rows), 'before this conversation is swapped', true, await liveStretch($))
    if (outcome === 'captured') await setMark($)
    else await pend($, 'swapped without a capture')
  }
  const r = await next(e)
  // A new conversation: the mark starts at its end, and nothing is attached yet.
  markUuid = undefined
  attached.clear()
  await setMark($).catch(() => undefined)

  return r
}

export const onLoadFailed: CatchHandler<Hook<'session.load'>> = async ($, e, next) => {
  $.ui.log(`Forge: the knowledge capture before this swap failed (${next.error.kind}). The stretch is pending.`)
  await pend($, 'swapped after a failed capture').catch(() => undefined)

  return next(e)
}

/**
 * Called from Forge's session.end hook. Session end allows no model call, so
 * what is left is recorded as pending for the next session.
 */
export async function endKnowledge($: Api): Promise<void> {
  if (turnsSinceCapture > 0 && (await hasFolder($))) await pend($, 'session ended').catch(() => undefined)
}

/** A capture now, of pending stretches and then this conversation: /forge capture and the pane's button. */
export async function captureNow($: Api): Promise<string> {
  if (!(await hasFolder($))) return 'Forge: this project has no knowledge/ folder. Run /forge init first.'
  const fromPending = await capturePending($)
  const rows = await sinceMark($)
  const { outcome, notes } = await captureWithRetries($, messagesText(rows), 'on request', false, await liveStretch($))
  if (outcome === 'captured') await setMark($)
  // Asked for by hand, the capture answers once its commit and sync are done:
  // taking the lock once waits for them, on this hook's own $.
  await locked($, async () => undefined)
  const lines = [...fromPending, ...notes]
  if (outcome === 'pending') return `Forge: the capture failed ${ATTEMPTS} times. Nothing in this conversation is lost; run /forge capture again.`

  return lines.length === 0 ? 'Forge: captured. Nothing changed.' : `Forge: captured.\n${lines.map(l => `- ${l}`).join('\n')}`
}


// ---------------------------------------------------------------- attaching entries

let folderCheck = { atMs: 0, isThere: false }

// Whether the project has knowledge/, for the busy paths: a folder found is
// trusted for 30 seconds, and a missing one is looked for again every time.
async function hasFolderSoon($: Api): Promise<boolean> {
  const now = await $.clock.now()
  if (folderCheck.isThere && now - folderCheck.atMs <= 30_000) return true
  folderCheck = { atMs: now, isThere: await hasFolder($) }

  return folderCheck.isThere
}

// The store keys are per project: the session's working directory.
async function statsKey($: Api): Promise<string> {
  return `knowledge-stats:${await $.session.cwd().catch(() => '')}`
}

// Adds to the counts kept across sessions, and shows them in the pane.
async function count($: Api, add: Partial<Omit<ForgeKnowledgeStats, 'since'>>): Promise<void> {
  const key = await statsKey($)
  for (let i = 0; i < 3; i++) {
    const held = (await $.store.get(key, { isVersioned: true })) as { value?: ForgeKnowledgeStats; version: number }
    const was = held.value ?? { ...NO_STATS, since: await today($) }
    const next: ForgeKnowledgeStats = { ...was }
    for (const [k, v] of Object.entries(add) as [keyof Omit<ForgeKnowledgeStats, 'since'>, number][]) next[k] = (was[k] ?? 0) + v
    const r = await $.store.set(key, next, { ifVersion: held.version })
    if (r.isSet) {
      await update($, knowledge, s => ({ ...s, stats: next }))
      return
    }
  }
}

// Entries not yet in the context, in order, within the budget; marks them attached.
function takeNew(entries: readonly Entry[], most: number, budget: number): Entry[] {
  const out: Entry[] = []
  let used = 0
  for (const e of entries) {
    if (out.length >= most || out.some(x => x.path === e.path)) continue
    if (attached.has(e.path) && attached.get(e.path) === e.version) continue
    if (used + e.text.length > budget) continue
    out.push(e)
    used += e.text.length
  }
  for (const e of out) attached.set(e.path, e.version)

  return out
}

// The entries a message refers to: by name or alias, then by a model check of
// the whole index and the recent messages. Null when none is new to the context.
async function entriesForMessage($: Api, text: string): Promise<string | null> {
  const entries = await readEntries($)
  if (entries.length === 0) return null
  const byName = nameMatches(entries, text)
  let byModel: Entry[] = []
  const index = await $.fs.read(INDEX).catch(() => '')
  if (typeof index === 'string' && index.trim() !== '') {
    const recent = await $.session.messages({ last: 6 }).catch(() => undefined)
    const r = await $.model.complete({
      model: await $.session.model(),
      effort: 'low',
      system: TURN_SYSTEM,
      prompt: [
        { text: `The index:\n${index}`, cache: true },
        { text: `Recent messages:\n${clip(Array.isArray(recent) ? messagesText(recent) : '', 6_000)}\n\nThe new message:\n${clip(text, 6_000)}\n\nAnswer with JSON only: {"paths":["systems/orders-db.md"]}.` },
      ],
      schema: SELECT_SCHEMA,
      maxTokens: 2_000,
    })
    if (r.isAnswered) {
      try {
        byModel = pickEntries(entries, parseSelect(r.text), Number.MAX_SAFE_INTEGER)
      } catch {
        // A reply of the wrong shape leaves the name matches alone.
      }
    } else $.ui.log(`Forge: the check for entries this message refers to failed (${(r as { reason?: string }).reason ?? 'no reason'}). Only exact names were matched.`, { to: 'debug' })
  }
  const fresh = takeNew([...byName, ...byModel], ATTACH_ENTRIES, ATTACH_CHARS)
  const names = new Set(byName.map(e => e.path))
  // The counts never hold up or break what is attached.
  await count($, {
    messages: 1,
    withEntries: byName.length + byModel.length > 0 ? 1 : 0,
    byName: fresh.filter(e => names.has(e.path)).length,
    byModel: fresh.filter(e => !names.has(e.path)).length,
  }).catch(() => undefined)

  return fresh.length === 0 ? null : attachBlock(fresh, await today($), 'the message refers to them')
}

export const onPromptSubmit: Hook<'prompt.submit'> = async ($, e, next) => {
  if (e.command !== undefined || e.isMeta || e.text.trim() === '' || !(await hasFolderSoon($))) return next(e)
  const block = await entriesForMessage($, e.text).catch(() => null)

  return next(block === null ? e : { ...e, context: [...(e.context ?? []), block] })
}

// The entry path a tool call reads, when it reads one in knowledge/.
const readPath = (input: { file_path?: unknown }) => {
  const m = typeof input.file_path === 'string' ? /(?:^|\/)knowledge\/((?:systems|environments|people|processes|decisions|open)\/[^/]+\.md)$/.exec(input.file_path) : null

  return m?.[1]
}

export const onToolCall: Hook<'tool.call'> = async ($, e, next) => {
  const r = await next(e)
  if (e.agentId !== undefined || (r as { deny?: string }).deny !== undefined || !(await hasFolderSoon($))) return r
  // Claude opening an entry itself: counted, and a miss when Forge had not attached it.
  const opened = e.tool === 'Read' ? readPath(e as { file_path?: unknown }) : undefined
  if (opened !== undefined) {
    await count($, { opened: 1, openedAttached: attached.has(opened) ? 1 : 0 }).catch(() => undefined)
    return r
  }
  const text = (r as { text?: unknown }).text
  if (typeof text !== 'string' || text === '') return r
  const fresh = takeNew(nameMatches(await readEntries($), text.slice(0, 50_000)), TOOL_ATTACH_ENTRIES, ATTACH_CHARS / 2)
  if (fresh.length === 0) return r
  await count($, { fromTools: fresh.length }).catch(() => undefined)

  return { ...r, context: [...((r as { context?: readonly string[] }).context ?? []), attachBlock(fresh, await today($), 'this tool output names them')] } as typeof r
}

/** The hit counts as /forge check and the pane say them. */
export function statsLines(s: ForgeKnowledgeStats): string[] {
  if (s.messages === 0 && s.opened === 0) return ['No messages counted yet.']
  const missed = s.opened - s.openedAttached

  return [
    `Since ${s.since}: ${s.withEntries} of ${s.messages} messages referred to entries. Forge attached ${s.byName} by name, ${s.byModel} by the model check and ${s.fromTools} from tool output.`,
    `Claude opened entries ${s.opened} times, ${missed} of them not attached: ${missed === 0 ? 'no misses' : `${missed} possible ${missed === 1 ? 'miss' : 'misses'}`}.`,
  ]
}

// ---------------------------------------------------------------- review and revert

async function reviewKey($: Api): Promise<string> {
  return `knowledge-reviewed:${await $.session.cwd().catch(() => '')}`
}
const isCommit = (arg: string) => /^[0-9a-f]{4,40}$/.test(arg)

/** `/forge review`: captures since the last review; with a commit, its diff. */
export async function reviewKnowledge($: Api, arg: string): Promise<string> {
  if ((await repoState($)) !== 'own') return 'Forge: knowledge/ is not its own git repository, so there is no capture history. Run /forge init to start one.'
  if (arg !== '') {
    if (!isCommit(arg)) return `Forge: ${arg} is not a commit. Use a hash from /forge review.`
    const show = await git($, ['show', '--format=%h %ad %s%n', '--date=format-local:%Y-%m-%d %H:%M', arg])
    if (!show || show.exitCode !== 0) return `Forge: no commit ${arg} in knowledge/.`

    return `Forge: capture ${arg}\n\`\`\`diff\n${clip(show.stdout.trimEnd(), 20_000)}\n\`\`\``
  }
  const since = (await $.store.get(await reviewKey($))) as string | undefined
  const known = since ? await git($, ['cat-file', '-e', `${since}^{commit}`]) : null
  const range = since && known?.exitCode === 0 ? [`${since}..HEAD`] : ['-n', '10']
  const log = await git($, ['log', '--format=%h%x09%ad%x09%s', '--date=format-local:%m-%d %H:%M', ...range])
  const head = await git($, ['rev-parse', 'HEAD'])
  if (head?.exitCode === 0) await $.store.set(await reviewKey($), head.stdout.trim())
  const rows = (log?.stdout ?? '').split('\n').filter(l => l.trim() !== '')
  if (rows.length === 0) return 'Forge: no captures since your last review.'
  const out = [
    since && known?.exitCode === 0
      ? `Forge: ${rows.length} ${rows.length === 1 ? 'change' : 'changes'} since your last review:`
      : `Forge: the ${rows.length === 1 ? 'most recent change' : `${rows.length} most recent changes`}:`,
  ]
  for (const row of rows) {
    const [hash = '', when = '', subject = ''] = row.split('\t')
    const files = await git($, ['show', '--stat', '--format=', hash])
    out.push(`- ${hash}  ${when}  ${subject.replace(/^chore: /, '')}`)
    // A seed or a big capture touches many files: the first 6 stand for the rest.
    const changed = (files?.stdout ?? '').split('\n').filter(l => l.includes('|'))
    for (const f of changed.slice(0, 6)) out.push(`    ${f.trim()}`)
    if (changed.length > 6) out.push(`    and ${changed.length - 6} more files`)
  }
  out.push('Run /forge review <commit> to see a change, or /forge revert <commit> to undo it.')

  return out.join('\n')
}

/** `/forge revert <commit>`: undoes one capture as a new commit and rebuilds the index. */
export async function revertKnowledge($: Api, arg: string): Promise<string> {
  if (!isCommit(arg)) return 'Forge: give a commit from /forge review, such as /forge revert 1a2b3c4.'
  if ((await repoState($)) !== 'own') return 'Forge: knowledge/ is not its own git repository, so Forge cannot revert there.'
  const r = await git($, ['revert', '--no-edit', arg])
  if (!r || r.exitCode !== 0) {
    await git($, ['revert', '--abort'])
    return `Forge: could not revert ${arg}: ${(r?.stderr ?? 'git did not run').trim().split('\n')[0]}. A later capture probably changed the same lines; edit the entry by hand instead.`
  }
  await writeIndex($)
  await commitKnowledge($, 'chore: rebuild the knowledge index after a revert')
  await refreshStatus($)

  return `Forge: reverted ${arg} and rebuilt the index.`
}

/** The /forge subcommands for knowledge/; null for anything else, which opens the pane. */
export async function knowledgeCommand($: Api, args: string): Promise<string | null> {
  const [word = '', rest = ''] = args.trim().split(/\s+(.*)/s)
  if (word === 'init') return initKnowledge($)
  if (word === 'check') return checkKnowledge($)
  if (word === 'review') return reviewKnowledge($, rest.trim())
  if (word === 'revert') return revertKnowledge($, rest.trim())
  if (word === 'capture') return captureNow($)
  if (word === 'sync') return syncCommand($, rest.trim())

  return null
}

// ---------------------------------------------------------------- sync between computers

// SSH that never waits on a prompt, and gives up on an unreachable host quickly.
const SSH = 'ssh -o BatchMode=yes -o ConnectTimeout=5'
const SIDE = 'forge/from-'
// Files Forge writes itself: a merge conflict in them is settled by taking the peer's copy.
const GENERATED = /^(INDEX\.md|README\.md|\.gitignore|[a-z]+\/\.gitkeep)$/
// Commits that only regenerate files, so a replay can drop them.
const REGENERATED = /^(chore: rebuild the knowledge index|chore: update the knowledge layout|chore: set up knowledge|chore: commit changes made by hand to generated files)/
// A peer that failed is left alone by the automatic syncs for this long.
const RETRY_MS = 60_000

const peerStatus = new Map<string, ForgePeerStatus>()

/** A peer address: `user@host:/path` over SSH, or an absolute path on this computer or a shared drive. */
export function parsePeer(address: string, name?: string): { url: string; name: string } | { error: string } {
  const isSafePath = (p: string) => /^\/[\w.\/-]+$/.test(p) && !p.split('/').includes('..')
  const isName = (n: string) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(n)
  const nameOf = (raw: string) => raw.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 32) || 'peer'
  let url: string
  let fallback: string
  const ssh = /^([A-Za-z_][\w.-]{0,31})@([A-Za-z0-9][A-Za-z0-9.-]{0,252}):(\/.*)$/.exec(address)
  if (ssh) {
    const [, user = '', host = '', path = ''] = ssh
    if (!isSafePath(path)) return { error: `${path} is not an absolute path of plain characters.` }
    url = `ssh://${user}@${host}${path}`
    fallback = nameOf(host.split('.')[0] ?? host)
  } else if (address.startsWith('/')) {
    if (!isSafePath(address)) return { error: `${address} is not an absolute path of plain characters.` }
    url = address
    const parts = address.replace(/\/+$/, '').split('/')
    fallback = nameOf(parts.at(-1) === 'knowledge' ? (parts.at(-2) ?? 'peer') : (parts.at(-1) ?? 'peer'))
  } else return { error: 'give the peer as user@host:/absolute/path/to/knowledge, or as an absolute path.' }
  const chosen = name ?? fallback
  if (!isName(chosen)) return { error: `${chosen} is not a usable name: use lower-case letters, digits, - and _.` }

  return { url, name: chosen }
}

/** What a failed git network call means, in words you can act on. */
export function explainGitError(stderr: string, url: string): { state: ForgePeerStatus['state']; detail: string } {
  const host = /^ssh:\/\/([^/]+)/.exec(url)?.[1] ?? url
  if (/Could not resolve hostname|Connection timed out|Connection refused|No route to host|Network is unreachable|Operation timed out|timed out/i.test(stderr))
    return { state: 'unreachable', detail: `${host} is not reachable` }
  if (/Permission denied|Host key verification failed|publickey|authentication/i.test(stderr))
    return { state: 'refused', detail: `SSH refused the login: run ssh ${host} once to accept its host key, and set up key login` }
  if (/does not appear to be a git repository|No such file or directory|not a git repository|repository .* not found/i.test(stderr))
    return { state: 'error', detail: 'no knowledge repository at that path' }

  return { state: 'error', detail: stderr.trim().split('\n')[0] ?? 'git failed' }
}

/** The trailer a capture commit carries: the transcript stretch it came from. */
export function stretchTrailer(s: Stretch): string {
  return `Forge-Stretch: ${s.fromByte}-${s.toByte} ${s.transcriptPath}`
}

/** A capture commit's stretch, read back from its trailer value. */
export function parseStretchTrailer(value: string): Stretch | null {
  const m = /^(\d+)-(\d+) (.+)$/.exec(value.trim())

  return m ? { transcriptPath: m[3] ?? '', fromByte: Number(m[1]), toByte: Number(m[2]), reason: 'replayed after a sync', at: '' } : null
}

// The stretch a live capture covers: the transcript since the last mark.
async function liveStretch($: Api): Promise<Stretch | undefined> {
  const info = await $.session.info().catch(() => undefined)
  if (!info?.transcriptPath) return undefined
  const size = await $.fs.stat(info.transcriptPath).then(
    st => st.size,
    () => 0,
  )

  return { transcriptPath: info.transcriptPath, fromByte: markTranscript === info.transcriptPath ? markByte : 0, toByte: size, reason: 'capture', at: '' }
}

// git with the batch-mode SSH, for calls that reach a peer.
async function gitPeer($: Api, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string } | null> {
  return git($, ['-c', `core.sshCommand=${SSH}`, ...args])
}

async function gitText($: Api, args: string[]): Promise<string> {
  const r = await git($, args)

  return r && r.exitCode === 0 ? r.stdout.trim() : ''
}

// This computer's name, as its side branch on the peers carries it.
async function myName($: Api): Promise<string> {
  const set = await gitText($, ['config', 'forge.name'])
  if (set !== '') return set
  const host = await $.process.run(['hostname'], { timeoutMs: 5_000 }).catch(() => null)
  const name = ((host?.stdout ?? '').trim().split('.')[0] ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '-') || 'computer'
  await git($, ['config', 'forge.name', name])

  return name
}

async function peers($: Api): Promise<string[]> {
  return (await gitText($, ['remote'])).split('\n').filter(n => n !== '')
}

// The branch a peer works on, learned once and kept in the repository's config.
async function peerBranch($: Api, name: string): Promise<string | null> {
  const kept = await gitText($, ['config', `remote.${name}.forgebranch`])
  if (kept !== '') return kept
  const r = await gitPeer($, ['ls-remote', '--symref', name, 'HEAD'])
  const branch = r && r.exitCode === 0 ? /ref: refs\/heads\/(\S+)\s+HEAD/.exec(r.stdout)?.[1] : undefined
  if (!branch) return null
  await git($, ['config', `remote.${name}.forgebranch`, branch])

  return branch
}

// Edits made by hand and not yet committed would be lost to a reset, so they get a commit first.
async function commitHandEdits($: Api): Promise<void> {
  const dirty = await gitText($, ['status', '--porcelain'])
  if (dirty === '') return
  const files = dirty.split('\n').map(l => l.slice(3).trim())
  const isGenerated = files.every(f => GENERATED.test(f))
  await commitKnowledge($, isGenerated ? 'chore: commit changes made by hand to generated files' : 'chore: commit changes made by hand')
}

// Takes the peer's side of a merge in the generated files, rebuilds the index and finishes it.
async function settleGenerated($: Api, files: string[]): Promise<boolean> {
  for (const f of files) await git($, ['checkout', '--theirs', '--', f])
  await writeIndex($)
  await git($, ['add', '-A'])
  const done = await git($, ['commit', '-q', '--no-edit'])

  return !!done && done.exitCode === 0
}

/**
 * Merges `ref` into this computer's branch. A conflict only in generated files
 * is settled; any other conflict makes Forge run its own unsynced captures
 * again on top of the peer's version, from their transcripts. Where that is not
 * possible (an edit by hand, a transcript gone), nothing changes and the
 * answer is `conflict`.
 */
async function mergeRef($: Api, ref: string): Promise<'nothing' | 'merged' | 'replayed' | 'conflict'> {
  const isIn = await git($, ['merge-base', '--is-ancestor', ref, 'HEAD'])
  if (isIn?.exitCode === 0) return 'nothing'
  await commitHandEdits($)
  const hasBase = (await git($, ['merge-base', 'HEAD', ref]))?.exitCode === 0
  // Two folders set up on their own share no history; their first merge allows that.
  const m = await git($, ['merge', '-q', '--no-edit', ...(hasBase ? [] : ['--allow-unrelated-histories']), ref])
  if (m?.exitCode === 0) {
    await writeIndex($)
    await commitKnowledge($, 'chore: rebuild the knowledge index after a sync')
    return 'merged'
  }
  const conflicted = (await gitText($, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(f => f !== '')
  if (conflicted.length > 0 && conflicted.every(f => GENERATED.test(f)) && (await settleGenerated($, conflicted))) return 'merged'
  await git($, ['merge', '--abort'])

  return replayOnto($, ref)
}

// Resets to `ref` and runs this computer's unsynced captures again on top of it.
async function replayOnto($: Api, ref: string): Promise<'replayed' | 'conflict'> {
  const log = await gitText($, ['log', '--reverse', '--format=%H%x1f%s%x1f%(trailers:key=Forge-Stretch,valueonly,separator=%x1e)%x1d', `${ref}..HEAD`])
  const stretches: Stretch[] = []
  for (const row of log.split('\x1d').map(r => r.trim()).filter(r => r !== '')) {
    const [, subject = '', trailer = ''] = row.split('\x1f')
    if (subject.startsWith('Merge ')) continue
    const stretch = parseStretchTrailer(trailer.split('\x1e')[0] ?? '')
    if (stretch) {
      const size = await $.fs.stat(stretch.transcriptPath).then(
        st => st.size,
        () => -1,
      )
      if (size < stretch.toByte) return 'conflict'
      stretches.push(stretch)
    } else if (!REGENERATED.test(subject)) return 'conflict'
  }
  // Before anything is dropped: each capture to run again is pending, so an
  // interruption leaves it to the next session, and a ref keeps the old commits.
  const at = new Date(await $.clock.now()).toISOString()
  const toRun = stretches.map(st => ({ ...st, reason: 'to run again after a sync', at }))
  await editPending($, all => [...all, ...toRun])
  await git($, ['update-ref', `refs/forge/before-sync-${at.replace(/[^0-9]/g, '')}`, 'HEAD'])
  const reset = await git($, ['reset', '-q', '--hard', ref])
  if (!reset || reset.exitCode !== 0) {
    await editPending($, all => all.filter(x => !toRun.some(t => stretchKey(t) === stretchKey(x))))
    return 'conflict'
  }
  for (const st of toRun) {
    const text = await readStretch($, st)
    try {
      const notes = await captureOnce($, text)
      await commitKnowledge($, 'chore: capture knowledge again after a sync', st)
      await editPending($, all => all.filter(x => stretchKey(x) !== stretchKey(st)))
      $.ui.log(`Forge: ran a capture again after a sync. ${notes.length === 0 ? 'Nothing changed.' : notes.join('; ')}`)
    } catch (err) {
      // It stays pending: the next session, or /forge capture, runs it.
      $.ui.log(`Forge: a capture to run again after a sync failed (${message(err)}). It is pending.`)
    }
  }
  await writeIndex($)
  await commitKnowledge($, 'chore: rebuild the knowledge index after a sync')

  return 'replayed'
}

async function setPeer($: Api, status: ForgePeerStatus): Promise<void> {
  peerStatus.set(status.name, status)
  await update($, knowledge, s => ({ ...s, peers: [...peerStatus.values()].sort((a, b) => a.name.localeCompare(b.name)) }))
}

// One peer: fetch and merge its branch, then hand it this computer's commits on a side branch.
async function syncPeer($: Api, name: string, how: { fetch: boolean; push: boolean; isAuto: boolean }): Promise<ForgePeerStatus> {
  const now = await $.clock.now()
  const url = await gitText($, ['remote', 'get-url', name])
  const flagged = await gitText($, ['config', `remote.${name}.forgeconflict`])
  const was = peerStatus.get(name)
  if (how.isAuto && flagged !== '') return was ?? { name, state: 'conflict', atMs: now, detail: flagged }
  if (how.isAuto && was && was.state !== 'synced' && now - was.atMs < RETRY_MS) return was
  const failed = async (r: { stderr: string } | null) => {
    const { state, detail } = explainGitError(r?.stderr ?? 'git did not run', url)
    const status = { name, state, atMs: now, detail }
    await setPeer($, status)
    return status
  }
  if (how.fetch) {
    const branch = await peerBranch($, name)
    if (branch === null) return failed(await gitPeer($, ['ls-remote', name, 'HEAD']))
    const f = await gitPeer($, ['fetch', '-q', name])
    if (!f || f.exitCode !== 0) return failed(f)
    const merged = await mergeRef($, `refs/remotes/${name}/${branch}`)
    if (merged === 'conflict') {
      const detail = `a conflict Forge cannot settle: merge ${name}/${branch} in knowledge/ by hand, then run /forge sync`
      await git($, ['config', `remote.${name}.forgeconflict`, detail])
      const status = { name, state: 'conflict' as const, atMs: now, detail }
      await setPeer($, status)
      return status
    }
    if (flagged !== '') await git($, ['config', '--unset', `remote.${name}.forgeconflict`])
  }
  if (how.push) {
    const p = await gitPeer($, ['push', '-q', '--force', name, `HEAD:refs/heads/${SIDE}${await myName($)}`])
    if (!p || p.exitCode !== 0) return failed(p)
  }
  const status = { name, state: 'synced' as const, atMs: now, detail: '' }
  await setPeer($, status)

  return status
}

/** Syncs with every peer, then merges the side branches peers pushed here. */
async function syncAll($: Api, how: { fetch?: boolean; push?: boolean; isAuto?: boolean } = {}): Promise<ForgePeerStatus[]> {
  if ((await repoState($)) !== 'own') return []
  const names = await peers($)
  const out: ForgePeerStatus[] = []
  for (const name of names) out.push(await syncPeer($, name, { fetch: how.fetch ?? true, push: how.push ?? true, isAuto: how.isAuto ?? false }))
  // A peer that can reach this computer, but not the other way, hands its commits over here.
  const sides = (await gitText($, ['for-each-ref', '--format=%(refname:short)', `refs/heads/${SIDE}`])).split('\n').filter(b => b !== '')
  for (const side of sides) {
    if ((await mergeRef($, side)) === 'conflict') {
      const name = side.slice(SIDE.length)
      const detail = `a conflict Forge cannot settle with what ${name} sent: merge ${side} in knowledge/ by hand`
      await setPeer($, { name, state: 'conflict', atMs: await $.clock.now(), detail })
      out.push(peerStatus.get(name) as ForgePeerStatus)
    }
  }
  if (names.length > 0 || sides.length > 0) await refreshStatus($)

  return out
}

/** One line per peer, as /forge check, /forge sync and the pane say it. */
export function peerLine(p: ForgePeerStatus, hhmm: string): string {
  if (p.state === 'synced') return `${p.name}: synced at ${hhmm}.`
  if (p.state === 'unreachable') return `${p.name}: not reachable at ${hhmm} (${p.detail}). Forge tries again at the next sync.`
  if (p.state === 'refused') return `${p.name}: ${p.detail}.`
  if (p.state === 'conflict') return `${p.name}: ${p.detail}.`

  return `${p.name}: sync failed at ${hhmm}: ${p.detail}.`
}

async function peerLines($: Api): Promise<string[]> {
  const names = await peers($).catch(() => [])
  if (names.length === 0) return ['No peers. /forge sync add <user>@<host>:<path> adds one.']

  return Promise.all(
    names.map(async n => {
      const p = peerStatus.get(n)
      return p ? peerLine(p, await clockText($, p.atMs)) : `${n}: not synced in this session yet.`
    }),
  )
}

async function clockText($: Api, ms: number): Promise<string> {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString().slice(11, 16)
  }
}

// Clones a peer's knowledge/ where this project has none yet: the new computer's first step.
async function clonePeer($: Api, url: string, name: string): Promise<string> {
  const cwd = await $.session.cwd().catch(() => undefined)
  if (cwd === undefined) return 'Forge: could not read the session folder.'
  const r = await $.process.run(['git', '-c', `core.sshCommand=${SSH}`, 'clone', '-q', '--origin', name, url, ROOT], { cwd, timeoutMs: 120_000 }).catch(() => null)
  if (!r || r.exitCode !== 0) return `Forge: could not copy knowledge/ from ${name}: ${explainGitError(r?.stderr ?? 'git did not run', url).detail}.`
  folderCheck = { atMs: 0, isThere: false }
  const branch = await gitText($, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch !== '') await git($, ['config', `remote.${name}.forgebranch`, branch])
  await writeIndex($)
  await refreshStatus($)
  const entries = (await readEntries($)).length

  return `Forge: copied knowledge/ from ${name}, with its history: ${entries} ${entries === 1 ? 'entry' : 'entries'}. Forge keeps the two in sync from now on.`
}

/** `/forge sync`, `sync add`, `sync list` and `sync remove`. */
export async function syncCommand($: Api, args: string): Promise<string> {
  const [word = '', ...rest] = args.split(/\s+/).filter(w => w !== '')
  if (word === 'add') {
    const [address = '', name] = rest
    const peer = parsePeer(address, name)
    if ('error' in peer) return `Forge: ${peer.error}`
    if (!(await hasFolder($))) return clonePeer($, peer.url, peer.name)
    const state = await repoState($)
    if (state !== 'own') return 'Forge: knowledge/ is not its own git repository. Run /forge init first.'
    if ((await peers($)).includes(peer.name)) return `Forge: there is already a peer named ${peer.name}. /forge sync remove ${peer.name} first, or give another name.`
    const added = await git($, ['remote', 'add', peer.name, peer.url])
    if (!added || added.exitCode !== 0) return `Forge: could not add ${peer.name}: ${(added?.stderr ?? 'git did not run').trim().split('\n')[0]}.`
    const probe = await gitPeer($, ['ls-remote', '--symref', peer.name, 'HEAD'])
    if (!probe || probe.exitCode !== 0) {
      await git($, ['remote', 'remove', peer.name])
      return `Forge: did not add ${peer.name}: ${explainGitError(probe?.stderr ?? 'git did not run', peer.url).detail}.`
    }
    const [status] = await locked($, () => syncAll($, {})).then(all => all.filter(s => s.name === peer.name))

    return `Forge: added ${peer.name}.\n${status ? peerLine(status, await clockText($, status.atMs)) : ''}`.trimEnd()
  }
  if (word === 'remove') {
    const name = rest[0] ?? ''
    if (!(await peers($)).includes(name)) return `Forge: there is no peer named ${name}.`
    await git($, ['remote', 'remove', name])
    peerStatus.delete(name)
    await update($, knowledge, s => ({ ...s, peers: s.peers.filter(p => p.name !== name) }))

    return `Forge: removed ${name}. Its copy of knowledge/ stays as it is.`
  }
  if (word === 'list') return `Forge: ${(await peerLines($)).join('\n')}`
  if (word !== '') return 'Forge: use /forge sync, /forge sync add <user>@<host>:<path> [name], /forge sync list or /forge sync remove <name>.'
  if ((await repoState($)) !== 'own') return 'Forge: knowledge/ is not its own git repository. Run /forge init first.'
  if ((await peers($)).length === 0) return 'Forge: no peers yet. /forge sync add <user>@<host>:<path> adds one.'
  const all = await locked($, () => syncAll($, {}))
  const lines = await Promise.all(all.map(async p => peerLine(p, await clockText($, p.atMs))))

  return `Forge: ${lines.join('\n')}`
}

/** The pane's status, read while drawing. */
export async function readKnowledge($: Api): Promise<ForgeKnowledgeStatus> {
  return read($, knowledge)
}
