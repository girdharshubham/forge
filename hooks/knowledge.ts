// The knowledge layer: the project's knowledge/ folder, its index in the context,
// and captures that turn a stretch of conversation into entries before it is lost.
import { atom, read, update } from 'claude-code'
import type { CatchHandler, EngineInterface, Hook, SessionMessage } from 'claude-code'

import type { ForgeKnowledgeStatus } from '../types'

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
const ENTRIES_CHARS = 100_000
// How much of one tool input or tool result goes into the conversation text.
const TOOL_INPUT_CHARS = 2_000
const TOOL_RESULT_CHARS = 4_000
const ENTRY_BYTES = 64 * 1024
// One $.fs read takes at most 4 MiB, so a transcript is read in pieces this size.
const READ_BYTES = 4 * 1024 * 1024
const RETRY = 'Retry the capture'
const LATER = 'Compact now, capture later'

export type Change = { path: string; content: string }
export type Reply = { changes: Change[]; notes: string[] }
export type Entry = { path: string; text: string; version?: number }
// A stretch of a transcript that was compacted or left without a capture, by byte range.
export type Stretch = { transcriptPath: string; fromByte: number; toByte: number; reason: string; at: string }

const NO_STATUS: ForgeKnowledgeStatus = { hasFolder: false, entries: 0, byType: [], pending: [], lastCapture: null, activity: '', isFailed: false }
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
// Captures in this session run one at a time, so two never write the same entry at once.
let queue: Promise<unknown> = Promise.resolve()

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

/** INDEX.md: one line per entry, grouped by type folder. */
export function renderIndex(entries: readonly Entry[]): string {
  const lines = ['# Knowledge index', '', 'One line per entry: its file under knowledge/, then its summary. Read the file when the work touches that thing.']
  if (entries.length === 0) lines.push('', 'No entries yet.')
  for (const folder of TYPES) {
    const inFolder = entries.filter(e => e.path.startsWith(`${folder}/`)).sort((a, b) => a.path.localeCompare(b.path))
    if (inFolder.length === 0) continue
    lines.push('', `## ${folder}`)
    for (const e of inFolder) lines.push(`- ${e.path}: ${frontmatter(e.text)?.summary ?? ''}`)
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
links: [environments/prod, people/dba-on-call]
source: where the facts came from, such as the session date or the command that showed them
verified: YYYY-MM-DD
---

- One fact per bullet.

Rules:
- One file per thing. A fact goes in its thing's file, never in a dated log.
- Record only facts the conversation states or shows. Do not guess.
- Set verified to today's date only when the conversation checked the fact against the live system, such as with a command's output. Otherwise keep the existing value, or leave it empty in a new file.
- Never write a secret, password, token, key, or personal data such as a phone number or a home address. Name where a secret is kept instead.
- To change an existing file, return its whole new text and keep its facts that still hold.
- Return only files that change. Return no changes when the stretch holds no lasting facts about the project's world.
- links names other files by their path without .md.`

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
        required: ['path', 'content'],
        properties: { path: { type: 'string' }, content: { type: 'string' } },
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
    'Answer with JSON only, in this shape: {"changes":[{"path":"systems/orders-db.md","content":"..."}],"notes":["added systems/orders-db.md: what it is"]}.',
    'path is relative to the knowledge folder. Each note is one short line that says what changed in which file.',
  ].join('\n')
}

/** The model's reply as changes and notes; throws when it is not that shape. */
export function parseReply(text: string): Reply {
  const body = text.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')
  const data = JSON.parse(body) as Partial<Reply>
  if (!Array.isArray(data.changes) || !Array.isArray(data.notes)) throw new Error('the reply is not {changes, notes}')
  const changes = data.changes.filter((c): c is Change => typeof c?.path === 'string' && typeof c?.content === 'string')
  const notes = data.notes.filter((n): n is string => typeof n === 'string')

  return { changes, notes }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

// ---------------------------------------------------------------- the folder

async function hasFolder($: Api): Promise<boolean> {
  return $.fs.stat(INDEX).then(
    s => s.kind === 'file',
    () => false,
  )
}

async function readEntries($: Api): Promise<Entry[]> {
  const out: Entry[] = []
  for (const folder of TYPES) {
    const listed = await $.fs.list(`${ROOT}/${folder}`).catch(() => [])
    for (const f of listed) {
      if (f.kind !== 'file' || !f.name.endsWith('.md')) continue
      const path = `${folder}/${f.name}`
      const stat = await $.fs.stat(`${ROOT}/${path}`)
      const text = await $.fs.read(`${ROOT}/${path}`)
      out.push({ path, text: typeof text === 'string' ? text : '', version: stat.version })
    }
  }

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
  await update($, knowledge, s => ({ ...s, hasFolder: isThere, entries: entries.length, byType, pending }))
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
    ...TYPES.map((t): [string, string] => [`${ROOT}/${t}/.gitkeep`, '']),
  ]
  const made: string[] = []
  for (const [path, text] of files) {
    const r = await $.fs.write(path, text, { ifVersion: 0 })
    if (r.isSet) made.push(path)
  }
  await refreshStatus($)

  return made.length === 0
    ? 'Forge: knowledge/ is already set up. Nothing changed.'
    : `Forge: created ${made.join(', ')}. The index loads at the start of each session and after each compaction or /clear.`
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
    const shown = entriesFor(entries, piece)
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
      const masked = await $.session.redact(change.content)
      if (masked !== change.content) notes.push(`masked a credential in ${change.path}`)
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
export async function captureWithRetries($: Api, conversation: string, where: string, canAsk: boolean): Promise<{ outcome: 'captured' | 'pending'; notes: string[] }> {
  if (conversation.trim() === '') return { outcome: 'captured', notes: [] }
  for (;;) {
    for (let n = 1; n <= ATTEMPTS; n++) {
      await setActivity($, `Capturing ${where}, attempt ${n} of ${ATTEMPTS}.`)
      try {
        const run = queue.then(() => captureOnce($, conversation))
        queue = run.catch(() => undefined)
        const notes = await run
        $.ui.log(`Forge: captured knowledge ${where}. ${notes.length === 0 ? 'Nothing changed.' : notes.join('; ')}`)
        const atMs = await $.clock.now()
        await update($, knowledge, s => ({ ...s, lastCapture: { atMs, notes } }))
        await setActivity($, '')
        await refreshStatus($)

        return { outcome: 'captured', notes }
      } catch (err) {
        $.ui.log(`Forge: the knowledge capture ${where} failed, attempt ${n} of ${ATTEMPTS}: ${message(err)}.${n < ATTEMPTS ? ' Retrying.' : ''}`)
      }
    }
    await setActivity($, `The capture ${where} failed ${ATTEMPTS} times.`, true)
    if (!canAsk) return { outcome: 'pending', notes: [] }
    // No one to ask (a -p run) or a dismissed question means the compaction goes ahead.
    const answer = await $.ui
      .ask(`Forge could not capture knowledge ${where} after ${ATTEMPTS} attempts. Retry, or go ahead and capture this stretch later with /forge-capture?`, [RETRY, LATER])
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
    const { outcome, notes } = await captureWithRetries($, text, `from the stretch left at ${s.at}`, false)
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
  await $.command.register({ name: 'forge-capture', description: 'Capture knowledge from this conversation into knowledge/ now' })
  if (!(await hasFolder($))) return
  await setMark($).catch(() => undefined)
  await refreshStatus($)
  // Stretches an earlier session left are captured in the background.
  void capturePending($).catch(() => undefined)
}

export const onPromptContext: Hook<'prompt.context'> = async ($, e, next) => {
  const r = await next(e)
  const index = await $.fs.read(INDEX).catch(() => '')
  if (typeof index !== 'string' || index.trim() === '') return r
  const lead = 'This project keeps its knowledge in knowledge/. The index below lists one entry per line. Read an entry\'s file before you rely on it, when the work touches that thing.\n\n'

  return { blocks: [...r.blocks, { name: 'forgeKnowledge', text: lead + index }] }
}

export const onTurnComplete: Hook<'turn.complete'> = async ($, e, next) => {
  if (e.agentId === undefined) turnsSinceCapture += 1

  return next(e)
}

export const onCompact: Hook<'session.compact'> = async ($, e, next) => {
  if (e.trigger === 'precompute' || e.agentId !== undefined || !(await hasFolder($))) return next(e)
  const rows = await sinceMark($, e.messages)
  const { outcome } = await captureWithRetries($, messagesText(rows), 'before this compaction', true)
  if (outcome === 'captured') await setMark($)
  else await pend($, 'compacted without a capture')
  const r = await next(e)
  // The summary and the kept rows are already captured.
  if (r.skip === undefined) await setMark($)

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
    const { outcome } = await captureWithRetries($, messagesText(rows), 'before this conversation is swapped', true)
    if (outcome === 'captured') await setMark($)
    else await pend($, 'swapped without a capture')
  }
  const r = await next(e)
  // A new conversation: the mark starts at its end.
  markUuid = undefined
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

/** A capture now, of pending stretches and then this conversation: /forge-capture and the pane's button. */
export async function captureNow($: Api): Promise<string> {
  if (!(await hasFolder($))) return 'Forge: this project has no knowledge/ folder. Run /forge init first.'
  const fromPending = await capturePending($)
  const rows = await sinceMark($)
  const { outcome, notes } = await captureWithRetries($, messagesText(rows), 'on request', false)
  if (outcome === 'captured') await setMark($)
  const lines = [...fromPending, ...notes]
  if (outcome === 'pending') return `Forge: the capture failed ${ATTEMPTS} times. Nothing in this conversation is lost; run /forge-capture again.`

  return lines.length === 0 ? 'Forge: captured. Nothing changed.' : `Forge: captured.\n${lines.map(l => `- ${l}`).join('\n')}`
}

export const onCaptureCommand: Hook<'command.run'> = async $ => ({ text: await captureNow($) })

/** The pane's status, read while drawing. */
export async function readKnowledge($: Api): Promise<ForgeKnowledgeStatus> {
  return read($, knowledge)
}
