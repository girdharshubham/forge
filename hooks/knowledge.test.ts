import { expect, test } from 'claude-code/testing'

import { capIndex, checkReport, chunks, ENTRIES_CHARS, entryProblem, explainGitError, groundChange, INDEX_CHARS, isEntryPath, nameMatches, parsePeer, parseReply, parseSelect, parseStretchTrailer, pickEntries, renderIndex, stretchTrailer, transcriptText, trustOf } from './knowledge'

const DAY = '2026-10-23'
const NOW = Date.parse(`${DAY}T12:00:00Z`)
const TRANSCRIPT = '/transcripts/s1.jsonl'

// A made-up entry, in the shape the spec gives.
const ORDERS_DB = `---
type: system
name: orders-db
summary: PostgreSQL 16 server holding the orders schema, private network only
links: [environments/prod]
source: session ${DAY}
verified: ${DAY}
---

- Reachable only from the app network.
`

const ROWS = [
  { role: 'user', text: 'Where does the orders schema live?', toolUses: [] },
  { role: 'assistant', text: 'It lives on orders-db, a PostgreSQL 16 server on the private network.', toolUses: [] },
  // The facts the scripted replies add, said in the conversation so that their quotes are found.
  { role: 'user', text: 'Reachable only from the app network. Admin key sk-abc123 is in the vault. Backups: point-in-time restore, 35 days.', toolUses: [] },
]

const pause = (ms: number) => new Promise<void>(r => (globalThis as unknown as { setTimeout: (f: () => void, n: number) => void }).setTimeout(r, ms))

type File = { text: string; version: number }

// A file system in memory, keyed by the path under the project, with versions
// that move on every write, as $.fs answers them.
// `on` is the test's own hook registration, typed loosely so one helper serves every event.
function memoryFs(on: any, files: Map<string, File>) {
  const key = (p: string) => {
    const i = p.indexOf('knowledge/')
    if (i >= 0) return p.slice(i)

    return p.endsWith('/knowledge') || p === 'knowledge' ? 'knowledge' : p
  }
  on('fs.stat', (_: unknown, e: { path: string }) => {
    const k = key(e.path)
    const f = files.get(k)
    if (f) return { value: { kind: 'file', size: f.text.length, mtimeMs: 0, isLink: false, version: f.version } }
    if ([...files.keys()].some(p => p.startsWith(`${k}/`))) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }

    return { deny: `ENOENT: ${k}` }
  })
  on('fs.read', (_: unknown, e: { path: string; offset?: number; length?: number }) => {
    const f = files.get(key(e.path))
    if (!f) return { deny: `ENOENT: ${e.path}` }
    const from = e.offset ?? 0

    return { value: f.text.slice(from, e.length === undefined ? undefined : from + e.length) }
  })
  on('fs.write', (_: unknown, e: { path: string; text: string; ifVersion?: number }) => {
    const k = key(e.path)
    const now = files.get(k)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isSet: false, version: now } }
    files.set(k, { text: e.text, version: now + 1 })

    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: now + 1 } }
  })
  on('fs.list', (_: unknown, e: { path: string }) => {
    const k = key(e.path)
    const names = [...files.keys()].filter(p => p.startsWith(`${k}/`) && !p.slice(k.length + 1).includes('/'))
    if (names.length === 0) return { deny: `ENOENT: ${k}` }

    return { value: names.map(p => ({ name: p.slice(k.length + 1), kind: 'file', size: 0, mtimeMs: 0, isLink: false })) }
  })
}

// The engine's side of a session that captures: the model, the transcript and the clock.
// A reply is the model's text, an Error for a failed call, or a function run while the model answers.
type Reply = string | Error | (() => string)

function engine(on: any, files: Map<string, File>, replies: Reply[], seen: { prompts: string[]; logs: string[]; order: string[]; asks: string[]; toolText?: string }, answer?: string, now = NOW) {
  memoryFs(on, files)
  on('clock.now', () => ({ value: now }))
  on('session.cwd', () => ({ value: '/work' }))
  const store = new Map<string, { value: unknown; version: number }>()
  on('store.get', (_: unknown, e: { key: string; isVersioned?: boolean }) => {
    const held = store.get(e.key)

    return e.isVersioned ? { value: held?.value, version: held?.version ?? 0 } : { value: held?.value }
  })
  on('store.set', (_: unknown, e: { key: string; value: unknown; ifVersion?: number }) => {
    const now = store.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== now) return { value: { isSet: false, version: now } }
    store.set(e.key, { value: e.value, version: now + 1 })

    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: now + 1 } }
  })
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.info', () => ({ value: { transcriptPath: TRANSCRIPT } }))
  on('session.messages', () => ({ value: ROWS }))
  on('session.redact', (_: unknown, e: { text: string }) => ({ value: e.text.replace(/sk-[A-Za-z0-9]+/g, '[REDACTED]') }))
  on('ui.log', (_: unknown, e: { text: string }) => {
    seen.logs.push(e.text)

    return { value: undefined }
  })
  on('command.register', (_: unknown, e: { name: string }) => ({ value: { command: e.name } }))
  on('tool.call', (_: unknown, e: { tool: string; questions?: { question: string }[] }) => {
    if (e.tool === 'Bash' || e.tool === 'Read') return { result: {}, text: seen.toolText ?? '' }
    if (e.tool !== 'AskUserQuestion') return { isError: true, result: undefined, text: 'not in the test' }
    const q = e.questions?.[0]?.question ?? ''
    seen.asks.push(q)
    if (answer === undefined) return { isError: true, result: undefined, text: 'dismissed' }

    return { result: { questions: e.questions, answers: { [q]: answer } }, text: `"${q}"="${answer}"` }
  })
  on('model.complete', (_: unknown, e: { prompt: string }) => {
    seen.prompts.push(e.prompt)
    seen.order.push('model')
    const queued = replies.shift() ?? new Error('no reply left')
    const next = typeof queued === 'function' ? queued() : queued
    if (next instanceof Error) return { value: { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded_error', usage: {} } }

    return { value: { isAnswered: true, text: next, usage: {}, model: 'claude-opus-5-5' } }
  })
  on('session.compact', () => {
    seen.order.push('core')

    return { messages: [{ role: 'user', text: 'Summary of the conversation so far.', toolUses: [] }] }
  })
}

const fresh = () => ({ prompts: [] as string[], logs: [] as string[], order: [] as string[], asks: [] as string[], toolText: '' })

const initialised = () =>
  new Map<string, File>([
    ['knowledge/INDEX.md', { text: renderIndex([]), version: 1 }],
    ['knowledge/systems/.gitkeep', { text: '', version: 1 }],
  ])

// A scripted capture reply. Each bullet quotes itself as evidence, so it holds
// wherever the conversation says the bullet word for word.
const reply = (changes: { path: string; content: string; evidence?: { bullet: string; quote: string }[]; removals?: { bullet: string; quote: string }[] }[], notes: string[] = []) =>
  JSON.stringify({
    changes: changes.map(c => ({
      ...c,
      evidence: c.evidence ?? [...c.content.matchAll(/^- (.+)$/gm)].map(m => ({ bullet: m[1], quote: m[1] })),
      removals: c.removals ?? [],
    })),
    notes,
  })

// ---------------------------------------------------------------- pure helpers

test('entry paths stay inside the type folders', () => {
  expect(isEntryPath('systems/orders-db.md')).toBe(true)
  expect(isEntryPath('decisions/use-postgres-16.md')).toBe(true)
  expect(isEntryPath('../secrets.md')).toBe(false)
  expect(isEntryPath('systems/../../x.md')).toBe(false)
  expect(isEntryPath('notes/orders-db.md')).toBe(false)
  expect(isEntryPath('INDEX.md')).toBe(false)
  expect(isEntryPath('systems/Orders DB.md')).toBe(false)
})

test('an entry needs frontmatter whose type matches its folder', () => {
  expect(entryProblem({ path: 'systems/orders-db.md', content: ORDERS_DB })).toBe(null)
  expect(entryProblem({ path: 'people/orders-db.md', content: ORDERS_DB })).toBe('type is not person')
  expect(entryProblem({ path: 'systems/orders-db.md', content: '- no frontmatter' })).toBe('no frontmatter')
})

test('the index lists one line per entry under its folder', () => {
  const index = renderIndex([{ path: 'systems/orders-db.md', text: ORDERS_DB }])
  expect(index).toContain('## systems')
  expect(index).toContain('- systems/orders-db.md: PostgreSQL 16 server holding the orders schema, private network only')
  expect(renderIndex([])).toContain('No entries yet.')
})

test('transcript text keeps the main conversation and drops subagents, summaries and thinking', () => {
  const lines = [
    { type: 'user', message: { role: 'user', content: 'Check the prod cluster.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret plan' }, { type: 'tool_use', name: 'Bash', input: { command: 'kubectl get nodes' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'node-1 Ready' }] } },
    { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: 'subagent text' } },
    { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'old summary' } },
    { type: 'system', subtype: 'compact_boundary' },
  ]
  const text = transcriptText(lines.map(l => JSON.stringify(l)).join('\n'))
  expect(text).toContain('[user] Check the prod cluster.')
  expect(text).toContain('[tool Bash] {"command":"kubectl get nodes"}')
  expect(text).toContain('[result] node-1 Ready')
  expect(text).not.toContain('secret plan')
  expect(text).not.toContain('subagent text')
  expect(text).not.toContain('old summary')
})

test('long text splits between paragraphs, and a fenced reply parses', () => {
  const parts = chunks(['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)].join('\n\n'), 130)
  expect(parts.length).toBe(2)
  expect(parts[0]).toBe(`${'a'.repeat(60)}\n\n${'b'.repeat(60)}`)
  expect(parseReply('```json\n{"changes":[],"notes":["none"]}\n```')).toEqual({ changes: [], notes: ['none'] })
  expect(() => parseReply('not json')).toThrow()
})

// ---------------------------------------------------------------- /forge init and loading

test('/forge init creates the layout once, and a second run rebuilds the index from the entries', async ($, on) => {
  const files = new Map<string, File>()
  engine(on, files, [], fresh())
  const first = await $.command.run({ command: 'forge', args: 'init' } as never)
  expect((first as { text: string }).text).toContain('knowledge/INDEX.md')
  for (const folder of ['systems', 'environments', 'people', 'processes', 'decisions', 'open']) expect(files.has(`knowledge/${folder}/.gitkeep`)).toBe(true)
  expect(files.get('knowledge/.gitignore')?.text).toBe('.pending.json\n')
  expect(files.get('knowledge/INDEX.md')?.text).toContain('No entries yet.')
  expect(files.get('knowledge/README.md')?.text).toContain('type must match the folder')

  const again = await $.command.run({ command: 'forge', args: 'init' } as never)
  expect((again as { text: string }).text).toContain('already set up')

  // An entry written by hand: the next run lists it, and leaves the other files alone.
  files.set('knowledge/systems/orders-db.md', { text: ORDERS_DB, version: 1 })
  files.set('knowledge/README.md', { text: '# my own notes\n', version: 4 })
  const rebuilt = await $.command.run({ command: 'forge', args: 'init' } as never)
  expect((rebuilt as { text: string }).text).toContain('Rebuilt knowledge/INDEX.md from 1 entry.')
  expect(files.get('knowledge/INDEX.md')?.text).toContain('- systems/orders-db.md: PostgreSQL 16 server')
  expect(files.get('knowledge/README.md')?.text).toBe('# my own notes\n')
})

test('the index joins the first message context only where the project has one', async ($, on) => {
  const files = new Map<string, File>()
  engine(on, files, [], fresh())
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  const none = await $.prompt.context({ blocks: [{ name: 'currentDate', text: DAY }] } as never)
  expect(none.blocks.map(b => b.name)).toEqual(['currentDate'])

  files.set('knowledge/INDEX.md', { text: renderIndex([{ path: 'systems/orders-db.md', text: ORDERS_DB }]), version: 1 })
  const withIndex = await $.prompt.context({ blocks: [{ name: 'currentDate', text: DAY }] } as never)
  expect(withIndex.blocks.map(b => b.name)).toEqual(['currentDate', 'forgeKnowledge'])
  expect(withIndex.blocks[1]?.text).toContain('systems/orders-db.md: PostgreSQL 16 server')
})

// ---------------------------------------------------------------- capture at compaction

test('a compaction waits for the capture, which writes the entry and the index', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  engine(on, files, [reply([{ path: 'systems/orders-db.md', content: ORDERS_DB }], ['added systems/orders-db.md'])], seen)
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)

  expect(seen.order).toEqual(['model', 'core'])
  expect(seen.prompts[0]).toContain('It lives on orders-db')
  expect(files.get('knowledge/systems/orders-db.md')?.text).toBe(ORDERS_DB)
  expect(files.get('knowledge/INDEX.md')?.text).toContain('- systems/orders-db.md: PostgreSQL 16 server')
  expect(seen.logs.some(l => l.includes('captured knowledge before this compaction') && l.includes('added systems/orders-db.md'))).toBe(true)
})

test('a precompute and a subagent compaction pass through without a capture', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  engine(on, files, [], seen)
  await $.session.compact({ trigger: 'precompute', messages: ROWS } as never)
  await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: ROWS } as never)
  expect(seen.order).toEqual(['core', 'core'])
})

test('a project without knowledge/ compacts with no capture', async ($, on) => {
  const seen = fresh()
  engine(on, new Map(), [], seen)
  await $.session.compact({ trigger: 'auto', messages: ROWS } as never)
  expect(seen.order).toEqual(['core'])
})

test('a change outside the type folders is skipped and a credential is masked', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  const leaky = ORDERS_DB.replace('- Reachable only from the app network.', '- Admin key sk-abc123 is in the vault.')
  engine(on, files, [reply([{ path: '../escape.md', content: ORDERS_DB }, { path: 'systems/orders-db.md', content: leaky }])], seen)
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)

  expect([...files.keys()].some(k => k.includes('escape'))).toBe(false)
  expect(files.get('knowledge/systems/orders-db.md')?.text).toContain('Admin key [REDACTED] is in the vault.')
  const log = seen.logs.find(l => l.includes('captured knowledge')) ?? ''
  expect(log).toContain('skipped ../escape.md')
  expect(log).toContain('masked a credential in systems/orders-db.md')
})

// ---------------------------------------------------------------- failure handling

test('a failing capture retries 3 times with a notice each time, then asks, and a retry goes on', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  const fail = new Error('overloaded')
  engine(on, files, [fail, fail, fail, reply([{ path: 'systems/orders-db.md', content: ORDERS_DB }])], seen, 'Retry the capture')
  await $.session.compact({ trigger: 'auto', messages: ROWS } as never)

  expect(seen.logs.filter(l => l.includes('failed, attempt')).map(l => /attempt (\d) of 3/.exec(l)?.[1])).toEqual(['1', '2', '3'])
  expect(seen.asks.length).toBe(1)
  expect(seen.order).toEqual(['model', 'model', 'model', 'model', 'core'])
  expect(files.has('knowledge/systems/orders-db.md')).toBe(true)
  expect(files.has('knowledge/.pending.json')).toBe(false)
})

test('going ahead without the capture compacts and records the stretch as pending', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  const fail = new Error('overloaded')
  files.set(TRANSCRIPT, { text: `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })}\n`, version: 1 })
  engine(on, files, [fail, fail, fail], seen, 'Compact now, capture later')
  await $.session.compact({ trigger: 'auto', messages: ROWS } as never)

  expect(seen.order).toEqual(['model', 'model', 'model', 'core'])
  const pending = JSON.parse(files.get('knowledge/.pending.json')?.text ?? '{}') as { stretches: { transcriptPath: string; reason: string }[] }
  expect(pending.stretches.length).toBe(1)
  expect(pending.stretches[0]?.transcriptPath).toBe(TRANSCRIPT)
  expect(pending.stretches[0]?.reason).toBe('compacted without a capture')
})

test('with no one to ask, the compaction goes ahead and the stretch is pending', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  const fail = new Error('overloaded')
  files.set(TRANSCRIPT, { text: `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })}\n`, version: 1 })
  engine(on, files, [fail, fail, fail], seen)
  await $.session.compact({ trigger: 'auto', messages: ROWS } as never)

  expect(seen.order.at(-1)).toBe('core')
  expect(files.has('knowledge/.pending.json')).toBe(true)
})

test('an entry changed while the capture ran fails that attempt, and the retry writes on the new text', async ($, on) => {
  const files = initialised()
  files.set('knowledge/systems/orders-db.md', { text: ORDERS_DB, version: 1 })
  const seen = fresh()
  const updated = ORDERS_DB.replace('- Reachable only from the app network.', '- Reachable only from the app network.\n- Backups: point-in-time restore, 35 days.')
  // Another writer changes the entry while the first model call runs.
  const whileRunning = () => {
    files.set('knowledge/systems/orders-db.md', { text: ORDERS_DB, version: 2 })

    return reply([{ path: 'systems/orders-db.md', content: updated }])
  }
  engine(on, files, [whileRunning, reply([{ path: 'systems/orders-db.md', content: updated }])], seen)
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)

  expect(seen.logs.some(l => l.includes('changed while the capture ran'))).toBe(true)
  expect(files.get('knowledge/systems/orders-db.md')?.text).toContain('Backups: point-in-time restore')
  expect(seen.order.at(-1)).toBe('core')
})

// ---------------------------------------------------------------- session end and /forge capture

test('session end records what is left as pending, with no model call', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  files.set(TRANSCRIPT, { text: `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })}\n`, version: 1 })
  engine(on, files, [], seen)
  on('turn.complete', () => ({ text: '' }))
  on('session.end', (_: unknown, e: { sessionId: string }) => ({ sessionId: e.sessionId }))
  await $.turn.complete({ turnId: 't1', reason: 'end_turn' } as never)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 's1', resume: {} } as never)

  expect(seen.prompts.length).toBe(0)
  const pending = JSON.parse(files.get('knowledge/.pending.json')?.text ?? '{}') as { stretches: { reason: string }[] }
  expect(pending.stretches.map(s => s.reason)).toEqual(['session ended'])
})

test('/forge capture captures a pending stretch from its transcript and clears it', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  const old = '/transcripts/s0.jsonl'
  const jsonl = [
    { type: 'user', message: { role: 'user', content: 'The release process needs two approvals.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Noted: two approvals per release.' }] } },
  ]
    .map(l => JSON.stringify(l))
    .join('\n')
  files.set(old, { text: `${jsonl}\n`, version: 1 })
  files.set('knowledge/.pending.json', { text: JSON.stringify({ stretches: [{ transcriptPath: old, fromByte: 0, toByte: jsonl.length + 1, reason: 'session ended', at: `${DAY}T10:00:00.000Z` }] }), version: 1 })
  const release = `---\ntype: process\nname: release\nsummary: How a release is approved\nlinks: []\nsource: session ${DAY}\nverified:\n---\n\n- The release process needs two approvals.\n`
  engine(on, files, [reply([{ path: 'processes/release.md', content: release }], ['added processes/release.md']), reply([])], seen)
  const out = await $.command.run({ command: 'forge', args: 'capture' } as never)

  expect(seen.prompts[0]).toContain('The release process needs two approvals.')
  expect(files.get('knowledge/processes/release.md')?.text).toBe(release)
  expect((JSON.parse(files.get('knowledge/.pending.json')?.text ?? '{}') as { stretches: unknown[] }).stretches.length).toBe(0)
  expect((out as { text: string }).text).toContain('added processes/release.md')
})

// What Forge's own session start reads, answered so the test stays offline.
function startQuietly(on: any) {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('clock.every', () => ({ deny: 'no timers in the test' }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: 'offline', isStdoutTruncated: false, isStderrTruncated: false } }))
}

const PANE = {
  plugin: 'forge',
  component: 'Pane',
  requestId: 'forge',
  props: { title: 'Forge', isFocused: false, bodyColumns: 140, placement: 'dock', scroll: { offset: 0, bodyRows: 80 }, view: {} },
} as const

test('the pane draws the knowledge section on every surface', async ($, on) => {
  const files = initialised()
  files.set('knowledge/systems/orders-db.md', { text: ORDERS_DB, version: 1 })
  const line = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'The orders-db backups run nightly.' } })}\n`
  files.set(TRANSCRIPT, { text: line, version: 1 })
  files.set('knowledge/.pending.json', { text: JSON.stringify({ stretches: [{ transcriptPath: TRANSCRIPT, fromByte: 0, toByte: line.length, reason: 'session ended', at: `${DAY}T10:00:00.000Z` }] }), version: 1 })
  // The pending stretch is captured in the background at start, and fails here.
  engine(on, files, [new Error('offline'), new Error('offline'), new Error('offline')], fresh())
  startQuietly(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await pause(100)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface } as never)
    expect(await ui.find({ type: 'Text', text: /KNOWLEDGE/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /1 entry/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /systems 1/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Not captured: session ended/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /failed 3 times/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: 'Capture now' })).toBeTruthy()
    await ui.unmount()
  }
})

test('Capture now captures the conversation and lists what changed', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  engine(on, files, [reply([{ path: 'systems/orders-db.md', content: ORDERS_DB }], ['added systems/orders-db.md'])], seen)
  startQuietly(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await pause(50)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: /No entries yet/ })).toBeTruthy()
  await ui.press({ key: 'knowledge-capture' })
  expect(seen.prompts[0]).toContain('It lives on orders-db')
  expect(files.get('knowledge/systems/orders-db.md')?.text).toBe(ORDERS_DB)
  expect(await ui.find({ type: 'Text', text: /Last capture/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /added systems\/orders-db\.md/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /systems 1/ })).toBeTruthy()
  await ui.unmount()
})

test('a project without knowledge/ draws no knowledge section', async ($, on) => {
  engine(on, new Map(), [], fresh())
  startQuietly(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: /KNOWLEDGE/ })).toBeFalsy()
  await ui.unmount()
})

test('a capture dates entries in your time zone, not in UTC', { options: { timeZone: 'Asia/Kolkata', timeZoneLabel: 'IST' } }, async ($, on) => {
  const files = initialised()
  const seen = fresh()
  // 20:00 UTC on the 23rd is already the 24th in Kolkata.
  engine(on, files, [reply([])], seen, undefined, Date.parse(`${DAY}T20:00:00Z`))
  startQuietly(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)

  expect(seen.prompts.at(-1)).toContain('Today is 2026-10-24.')
})

test('a pending stretch whose transcript is gone stays pending and the pane says why', async ($, on) => {
  const files = initialised()
  files.set('knowledge/.pending.json', { text: JSON.stringify({ stretches: [{ transcriptPath: '/transcripts/deleted.jsonl', fromByte: 0, toByte: 10, reason: 'session ended', at: `${DAY}T10:00:00.000Z` }] }), version: 1 })
  const seen = fresh()
  engine(on, files, [], seen)
  startQuietly(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await pause(50)

  expect(seen.prompts.length).toBe(0)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: /Not captured: session ended, .*, its transcript could not be read/ })).toBeTruthy()
  await ui.unmount()
})

// ---------------------------------------------------------------- 0.4.0: scale, git and checks

// A made-up entry of about `size` characters.
const bigEntry = (folder: string, type: string, name: string, size = 4_000) => ({
  path: `${folder}/${name}.md`,
  text: `---\ntype: ${type}\nname: ${name}\nsummary: ${name} in the made-up example project\nlinks: []\nsource: test\nverified:\n---\n\n${'- A fact about it.\n'.repeat(Math.ceil(size / 18))}`,
})

test('the index in context keeps a share of every type when it is too long', () => {
  const entries = [
    ...Array.from({ length: 900 }, (_, i) => bigEntry('systems', 'system', `cluster-${i}`, 100)),
    ...Array.from({ length: 300 }, (_, i) => bigEntry('people', 'person', `person-${i}`, 100)),
  ]
  const index = renderIndex(entries)
  expect(index.length).toBeGreaterThan(INDEX_CHARS)
  const capped = capIndex(index)
  expect(capped.length).toBeLessThanOrEqual(INDEX_CHARS)
  expect(capped).toContain('## systems')
  expect(capped).toContain('## people')
  expect(capped).toContain('- systems/cluster-0.md:')
  expect(capped).toContain('- people/person-0.md:')
  expect(capped).toMatch(/- \d+ more in this type: see knowledge\/INDEX.md./)
  const short = renderIndex(entries.slice(0, 3))
  expect(capIndex(short)).toBe(short)
})

test('a selection keeps its order, skips unknown paths and stops at the budget', () => {
  const entries = [bigEntry('systems', 'system', 'a', 50), bigEntry('systems', 'system', 'b', 50), bigEntry('people', 'person', 'c', 50)]
  expect(pickEntries(entries, ['people/c.md', 'systems/missing.md', 'systems/a.md']).map(e => e.path)).toEqual(['people/c.md', 'systems/a.md'])
  expect(pickEntries(entries, ['systems/a.md', 'systems/b.md'], (entries[0]?.text.length ?? 0) + 1).map(e => e.path)).toEqual(['systems/a.md'])
  expect(parseSelect('```json\n{"paths":["systems/a.md"]}\n```')).toEqual(['systems/a.md'])
  expect(() => parseSelect('{"files":[]}')).toThrow()
})

test('the check report names wrong types, shared names and the size against the limits', () => {
  const report = checkReport(
    [
      { path: 'systems/orders-db.md', text: ORDERS_DB },
      { path: 'environments/orders-db.md', text: ORDERS_DB.replace('type: system', 'type: environment') },
      { path: 'people/orders-db.md', text: ORDERS_DB },
    ],
    renderIndex([{ path: 'systems/orders-db.md', text: ORDERS_DB }]),
  ).join('\n')
  expect(report).toContain('INDEX.md does not list 2 of 3 entries. Run /forge init to rebuild it.')
  expect(report).toContain('3 entries')
  expect(report).toContain(`Each capture sees every entry, up to ${ENTRIES_CHARS} characters.`)
  expect(report).toContain('people/orders-db.md: type is not person')
  expect(report).toContain('orders-db: one name in systems/orders-db.md and environments/orders-db.md and people/orders-db.md')
  const one = [{ path: 'systems/orders-db.md', text: ORDERS_DB }]
  const clean = checkReport(one, renderIndex(one)).join('\n')
  expect(clean).toContain('No problems found.')
  expect(clean).not.toContain('does not list')
})

// git in knowledge/, played by the test: its repository state and the commits it made.
function fakeGit(on: any, state: { prefix: string | null; commits: string[]; commitError?: string; isMissing?: boolean; calls?: string[]; log?: string; revertError?: string }) {
  on('process.run', (_: unknown, e: { argv: readonly string[] }) => {
    if (state.isMissing) return { deny: 'ENOENT: git' }
    const args = e.argv.slice(3)
    state.calls?.push(args.join(' '))
    const ok = (stdout = '', exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok('9f8e7d6c5b4a\n')
    if (args[0] === 'cat-file') return ok()
    if (args[0] === 'log') return ok(state.log ?? '')
    if (args[0] === 'show' && args.includes('--stat')) return ok(' systems/orders-db.md | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n')
    if (args[0] === 'show') return ok('1a2b3c4 2026-10-23 12:00 chore: capture knowledge on request\n\n-- Old fact.\n+- New fact.\n')
    if (args[0] === 'revert') return state.revertError ? ok('', 1, state.revertError) : ok()
    if (args[0] === 'rev-parse') return state.prefix === null ? ok('', 128, 'fatal: not a git repository') : ok(`${state.prefix}\n`)
    if (args[0] === 'init') {
      state.prefix = ''
      return ok()
    }
    if (args[0] === 'add') return ok()
    if (args[0] === 'diff') return ok('', 1)
    if (args[0] === 'commit') {
      if (state.commitError) return ok('', 128, state.commitError)
      state.commits.push(args[args.indexOf('-m') + 1] ?? '')
      return ok()
    }

    return ok('', 1, 'unexpected')
  })
}

test('/forge init starts a repository in knowledge/, and each capture is committed there', async ($, on) => {
  const files = new Map<string, File>()
  const seen = fresh()
  const repo = { prefix: null as string | null, commits: [] as string[] }
  engine(on, files, [reply([{ path: 'systems/orders-db.md', content: ORDERS_DB }])], seen)
  fakeGit(on, repo)
  const out = await $.command.run({ command: 'forge', args: 'init' } as never)
  expect((out as { text: string }).text).toContain('Started a git repository in knowledge/.')
  expect(repo.commits).toEqual(['chore: set up knowledge'])

  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)
  await pause(50)
  expect(seen.order).toContain('core')
  expect(repo.commits).toEqual(['chore: set up knowledge', 'chore: capture knowledge before this compaction'])
})

test('inside another repository, Forge leaves commits to it', async ($, on) => {
  const files = new Map<string, File>()
  const repo = { prefix: 'knowledge/' as string | null, commits: [] as string[] }
  engine(on, files, [reply([{ path: 'systems/orders-db.md', content: ORDERS_DB }])], fresh())
  fakeGit(on, repo)
  const out = await $.command.run({ command: 'forge', args: 'init' } as never)
  expect((out as { text: string }).text).toContain('inside another git repository')
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)
  await pause(50)
  expect(repo.commits).toEqual([])
})

test('without git, init and captures still work', async ($, on) => {
  const files = new Map<string, File>()
  const repo = { prefix: null as string | null, commits: [] as string[], isMissing: true }
  engine(on, files, [reply([{ path: 'systems/orders-db.md', content: ORDERS_DB }])], fresh())
  fakeGit(on, repo)
  const out = await $.command.run({ command: 'forge', args: 'init' } as never)
  expect((out as { text: string }).text).toContain('git was not found')
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)
  expect(files.get('knowledge/systems/orders-db.md')?.text).toBe(ORDERS_DB)
})

test('a commit that fails is logged once and the captures go on', async ($, on) => {
  const files = initialised()
  const seen = fresh()
  const repo = { prefix: '' as string | null, commits: [] as string[], commitError: 'Author identity unknown\n*** Please tell me who you are.' }
  engine(on, files, [reply([{ path: 'systems/orders-db.md', content: ORDERS_DB }]), reply([])], seen)
  fakeGit(on, repo)
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)
  await pause(50)
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)
  await pause(50)
  expect(seen.order).toEqual(['model', 'core', 'model', 'core'])
  expect(seen.logs.filter(l => l.includes('could not commit the capture in knowledge/: Author identity unknown')).length).toBe(1)
})

test('past the limit, a first call picks the entries the capture sees', async ($, on) => {
  const files = initialised()
  const entries = Array.from({ length: 30 }, (_, i) => bigEntry('systems', 'system', `cluster-${i}`))
  for (const e of entries) files.set(`knowledge/${e.path}`, { text: e.text, version: 1 })
  files.set('knowledge/INDEX.md', { text: renderIndex(entries), version: 1 })
  const seen = fresh()
  engine(on, files, [JSON.stringify({ paths: ['systems/cluster-7.md'] }), reply([])], seen)
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)

  expect(seen.prompts.length).toBe(2)
  expect(seen.prompts[0]).toContain('The index:')
  expect(seen.prompts[0]).toContain('It lives on orders-db')
  expect(seen.prompts[1]).toContain('=== systems/cluster-7.md')
  expect(seen.prompts[1]).not.toContain('=== systems/cluster-8.md')
})

test('when the selection call fails, the capture picks entries by name', async ($, on) => {
  const files = initialised()
  const entries = [...Array.from({ length: 30 }, (_, i) => bigEntry('systems', 'system', `cluster-${i}`)), bigEntry('systems', 'system', 'orders-db')]
  for (const e of entries) files.set(`knowledge/${e.path}`, { text: e.text, version: 1 })
  const seen = fresh()
  engine(on, files, [new Error('overloaded'), reply([])], seen)
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)

  expect(seen.prompts[1]).toContain('=== systems/orders-db.md')
  expect(seen.prompts[1]).not.toContain('=== systems/cluster-3.md')
  expect(seen.logs.some(l => l.includes('picked entries by name'))).toBe(true)
})

test('a long index is cut to fit the context, and says where the rest is', async ($, on) => {
  const files = new Map<string, File>()
  const entries = Array.from({ length: 1200 }, (_, i) => bigEntry('systems', 'system', `cluster-${i}`, 100))
  files.set('knowledge/INDEX.md', { text: renderIndex(entries), version: 1 })
  engine(on, files, [], fresh())
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  const r = await $.prompt.context({ blocks: [] } as never)
  const text = r.blocks.find(b => b.name === 'forgeKnowledge')?.text ?? ''
  expect(text).toContain('cut to fit; knowledge/INDEX.md lists every entry')
  expect(text.length).toBeLessThan(INDEX_CHARS + 400)
})

test('/forge check reports on the folder', async ($, on) => {
  const files = initialised()
  files.set('knowledge/systems/orders-db.md', { text: ORDERS_DB, version: 1 })
  files.set('knowledge/people/orders-db.md', { text: ORDERS_DB, version: 1 })
  const repo = { prefix: '' as string | null, commits: [] as string[] }
  engine(on, files, [], fresh())
  fakeGit(on, repo)
  const out = (await $.command.run({ command: 'forge', args: 'check' } as never)) as { text: string }
  expect(out.text).toContain('2 entries')
  expect(out.text).toContain('people/orders-db.md: type is not person')
  expect(out.text).toContain('Captures are committed in knowledge/.')
})

// ---------------------------------------------------------------- 0.5.0: grounding, attaching, review

const SAID = 'orders-db runs PostgreSQL 16. People call it the order store. The weekly backup check moved to Mondays.'

test('a fact stays only with a quote from the conversation, and a removal needs one too', () => {
  const before = `---\ntype: system\nname: orders-db\nsummary: s\naliases: []\nlinks: []\nsource: x\nverified:\n---\n\n- Holds the orders schema.\n- Backups run nightly.\n`
  const content = `---\ntype: system\nname: orders-db\nsummary: s\naliases: [the order store, the vault]\nlinks: []\nsource: x\nverified:\n---\n\n- Holds the orders schema.\n- Runs PostgreSQL 16.\n- Runs on three nodes.\n`
  const r = groundChange(before, {
    path: 'systems/orders-db.md',
    content,
    evidence: [
      { bullet: 'Runs PostgreSQL 16.', quote: 'orders-db runs PostgreSQL 16' },
      { bullet: 'Runs on three nodes.', quote: 'three nodes' },
    ],
    removals: [],
  }, SAID)
  // Grounded: kept. A two-word quote: dropped. Removed with no quote: kept. An alias the conversation never used: dropped.
  expect(r.content).toContain('- Runs PostgreSQL 16.')
  expect(r.content).not.toContain('three nodes')
  expect(r.content).toContain('- Backups run nightly.')
  expect(r.content).toContain('aliases: [the order store]')
  expect(r.notes.some(n => n.startsWith('dropped a fact with no quote'))).toBe(true)
  expect(r.notes.some(n => n.startsWith('kept a fact the capture removed with no quote'))).toBe(true)
  expect(r.notes.some(n => n.includes('the vault'))).toBe(true)

  const removed = groundChange(before, {
    path: 'systems/orders-db.md',
    content: before.replace('- Backups run nightly.\n', ''),
    evidence: [],
    removals: [{ bullet: 'Backups run nightly.', quote: 'The weekly backup check moved to Mondays' }],
  }, SAID)
  expect(removed.content).not.toContain('Backups run nightly.')
  expect(groundChange(before, { path: 'systems/orders-db.md', content: before, evidence: [], removals: [] }, SAID).content).toBe(null)
  expect(groundChange(undefined, { path: 'systems/new.md', content: '---\ntype: system\nname: new\nsummary: s\n---\n\n- Guessed.\n', evidence: [], removals: [] }, SAID).content).toBe(null)
})

test('names, aliases and trust marks', () => {
  const billing = { path: 'systems/billing-api.md', text: '---\ntype: system\nname: billing-api\nsummary: Bills customers\naliases: [the invoicer, invoicer]\n---\n\n- x\n' }
  const c1 = { path: 'systems/cluster-1.md', text: '---\ntype: system\nname: cluster-1\nsummary: c\n---\n' }
  const c11 = { path: 'systems/cluster-11.md', text: '---\ntype: system\nname: cluster-11\nsummary: c\n---\n' }
  expect(renderIndex([billing])).toContain('- systems/billing-api.md: Bills customers (also: the invoicer, invoicer)')
  expect(nameMatches([billing, c1, c11], 'Is the Invoicer on cluster-11 yet?').map(e => e.path)).toEqual(['systems/billing-api.md', 'systems/cluster-11.md'])
  expect(nameMatches([billing, c1], 'pod billing-api-7f on cluster-1-pool').map(e => e.path)).toEqual(['systems/billing-api.md', 'systems/cluster-1.md'])
  expect(nameMatches([billing], 'old-billing-api')).toEqual([])
  expect(trustOf(billing.text, DAY)).toContain('never checked against a live system')
  expect(trustOf('---\nverified: 2026-10-20\n---\n', DAY)).toBe('checked 2026-10-20')
  expect(trustOf('---\nverified: 2026-08-01\n---\n', DAY)).toContain('83 days ago: check the live system')
})

const BILLING = '---\ntype: system\nname: billing-api\nsummary: Made-up service that bills customers\naliases: [the invoicer]\nlinks: []\nsource: test\nverified: 2026-10-20\n---\n\n- Runs on cluster-11.\n'

// A project with three entries and their index, for the attaching tests.
function attachProject(): Map<string, File> {
  const files = initialised()
  files.set('knowledge/systems/orders-db.md', { text: ORDERS_DB, version: 1 })
  files.set('knowledge/systems/billing-api.md', { text: BILLING, version: 1 })
  files.set('knowledge/people/dana-ruiz.md', { text: '---\ntype: person\nname: dana-ruiz\nsummary: DBA on call\nlinks: []\nsource: test\nverified:\n---\n\n- Approves schema changes.\n', version: 1 })
  files.set('knowledge/INDEX.md', {
    text: renderIndex([...files.entries()].filter(([k]) => /knowledge\/\w+\/.+\.md$/.test(k)).map(([k, f]) => ({ path: k.slice('knowledge/'.length), text: f.text }))),
    version: 1,
  })

  return files
}

test('a message brings the entries it names, and the ones the model check picks, once per conversation', async ($, on) => {
  const files = attachProject()
  const seen = fresh()
  // Model replies: the checks for the first two messages, the capture at the compaction, the check for the third.
  engine(on, files, [JSON.stringify({ paths: ['people/dana-ruiz.md'] }), JSON.stringify({ paths: [] }), reply([]), JSON.stringify({ paths: [] })], seen)
  const contexts: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    contexts.push(e.context)

    return { text: e.text, context: e.context }
  })
  await $.prompt.submit({ text: 'Can the invoicer move today, and who signs off the schema change?', wait: false, origin: { kind: 'composer' } } as never)
  const first = contexts[0]?.join('\n') ?? ''
  expect(first).toContain('=== knowledge/systems/billing-api.md (checked 2026-10-20)')
  expect(first).toContain('=== knowledge/people/dana-ruiz.md (never checked against a live system')
  expect(first).not.toContain('orders-db.md')
  expect(seen.prompts[0]).toContain('The index:')

  // Named again: already in the context, so nothing new comes along.
  await $.prompt.submit({ text: 'And the invoicer after that?', wait: false, origin: { kind: 'composer' } } as never)
  expect(contexts[1]).toBeUndefined()

  // After a compaction the summary has replaced it, so it comes again.
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)
  seen.order.length = 0
  await $.prompt.submit({ text: 'Where does the invoicer run?', wait: false, origin: { kind: 'composer' } } as never)
  expect(contexts.at(-1)?.join('\n') ?? '').toContain('knowledge/systems/billing-api.md')
})

test('a slash command brings no entries and costs no model call', async ($, on) => {
  const seen = fresh()
  engine(on, attachProject(), [], seen)
  const contexts: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    contexts.push(e.context)

    return { text: e.text }
  })
  await $.prompt.submit({ text: '/forge check the invoicer', command: { name: 'forge', args: 'check the invoicer' }, wait: false, origin: { kind: 'composer' } } as never)
  expect(contexts[0]).toBeUndefined()
  expect(seen.prompts.length).toBe(0)
})

test('tool output that names an entry brings it, and Claude reading one itself counts as a miss', async ($, on) => {
  const seen = fresh()
  engine(on, attachProject(), [reply([])], seen)
  // A fresh conversation: the module keeps the entries attached in an earlier test.
  await $.session.compact({ trigger: 'manual', messages: ROWS } as never)
  seen.toolText = 'NAME            STATUS\nbilling-api-7f  Running on cluster-11\norders-db-0     Running'
  const r = (await $.tool.call({ tool: 'Bash', command: 'kubectl get pods' } as never)) as { context?: readonly string[] }
  const block = r.context?.join('\n') ?? ''
  expect(block).toContain('because this tool output names them')
  expect(block).toContain('knowledge/systems/orders-db.md')
  expect(block).toContain('knowledge/systems/billing-api.md')

  seen.toolText = 'the file'
  await $.tool.call({ tool: 'Read', file_path: '/work/knowledge/people/dana-ruiz.md' } as never)
  await $.tool.call({ tool: 'Read', file_path: '/work/knowledge/systems/orders-db.md' } as never)
  const out = (await $.command.run({ command: 'forge', args: 'check' } as never)) as { text: string }
  expect(out.text).toContain('attached 0 by name, 0 by the model check and 2 from tool output')
  expect(out.text).toContain('Claude opened entries 2 times, 1 of them not attached: 1 possible miss.')
})

test('/forge review lists the captures since the last review, and shows one', async ($, on) => {
  const files = initialised()
  const repo = { prefix: '' as string | null, commits: [] as string[], calls: [] as string[], log: '1a2b3c4\t10-23 12:00\tchore: capture knowledge on request\n' }
  engine(on, files, [], fresh())
  fakeGit(on, repo)
  const list = (await $.command.run({ command: 'forge', args: 'review' } as never)) as { text: string }
  expect(list.text).toContain('- 1a2b3c4  10-23 12:00  capture knowledge on request')
  expect(list.text).toContain('systems/orders-db.md | 2 +-')
  expect(repo.calls).toContain('log --format=%h%x09%ad%x09%s --date=format-local:%m-%d %H:%M -n 10')

  repo.log = ''
  const again = (await $.command.run({ command: 'forge', args: 'review' } as never)) as { text: string }
  expect(again.text).toBe('Forge: no captures since your last review.')
  expect(repo.calls.some(c => c.includes('9f8e7d6c5b4a..HEAD'))).toBe(true)

  const one = (await $.command.run({ command: 'forge', args: 'review 1a2b3c4' } as never)) as { text: string }
  expect(one.text).toContain('+- New fact.')
  const bad = (await $.command.run({ command: 'forge', args: 'review HEAD; rm -rf /' } as never)) as { text: string }
  expect(bad.text).toContain('is not a commit')
})

test('/forge revert undoes a capture and rebuilds the index, and a failed revert is aborted', async ($, on) => {
  const files = initialised()
  files.set('knowledge/systems/orders-db.md', { text: ORDERS_DB, version: 1 })
  const repo = { prefix: '' as string | null, commits: [] as string[], calls: [] as string[] }
  engine(on, files, [], fresh())
  fakeGit(on, repo)
  const done = (await $.command.run({ command: 'forge', args: 'revert 1a2b3c4' } as never)) as { text: string }
  expect(done.text).toBe('Forge: reverted 1a2b3c4 and rebuilt the index.')
  expect(repo.calls).toContain('revert --no-edit 1a2b3c4')
  expect(files.get('knowledge/INDEX.md')?.text).toContain('- systems/orders-db.md:')
  expect(repo.commits).toEqual(['chore: rebuild the knowledge index after a revert'])

  const failing = { prefix: '' as string | null, commits: [] as string[], calls: [] as string[], revertError: 'error: could not revert 1a2b3c4' }
  repo.calls.length = 0
  Object.assign(repo, failing)
  const failed = (await $.command.run({ command: 'forge', args: 'revert 1a2b3c4' } as never)) as { text: string }
  expect(failed.text).toContain('could not revert 1a2b3c4')
  expect(repo.calls).toContain('revert --abort')
})

// ---------------------------------------------------------------- 0.7.0: sync between computers

test('a peer address is user@host:/path or an absolute path, and nothing else gets through', () => {
  expect(parsePeer('alex@laptop.local:/home/alex/work/knowledge')).toEqual({ url: 'ssh://alex@laptop.local/home/alex/work/knowledge', name: 'laptop' })
  expect(parsePeer('alex@laptop.local:/home/alex/work/knowledge', 'lap')).toEqual({ url: 'ssh://alex@laptop.local/home/alex/work/knowledge', name: 'lap' })
  expect(parsePeer('/mnt/share/desk/knowledge')).toEqual({ url: '/mnt/share/desk/knowledge', name: 'desk' })
  for (const bad of ['-oProxyCommand=touch@x:/tmp', 'alex@-host:/p', 'alex@host:relative/path', 'alex@host:/a/../b', 'alex@host:/a b', 'relative/path', 'alex@host:/p;rm']) {
    expect('error' in parsePeer(bad)).toBe(true)
  }
  expect('error' in parsePeer('/mnt/k', 'Bad Name')).toBe(true)
})

test('a failed sync says what to do', () => {
  const url = 'ssh://alex@laptop.local/home/alex/work/knowledge'
  expect(explainGitError('ssh: Could not resolve hostname laptop.local: Name or service not known', url)).toEqual({ state: 'unreachable', detail: 'alex@laptop.local is not reachable' })
  expect(explainGitError('Host key verification failed.', url).state).toBe('refused')
  expect(explainGitError('alex@laptop.local: Permission denied (publickey).', url).detail).toContain('run ssh alex@laptop.local once')
  expect(explainGitError("fatal: '/home/alex/work/knowledge' does not appear to be a git repository", url).detail).toBe('no knowledge repository at that path')
})

test('a capture commit names its transcript stretch, and reads back', () => {
  const s = { transcriptPath: '/home/alex/.claude/projects/my work/s1.jsonl', fromByte: 1200, toByte: 98_000, reason: 'capture', at: '' }
  const t = stretchTrailer(s)
  expect(t).toBe('Forge-Stretch: 1200-98000 /home/alex/.claude/projects/my work/s1.jsonl')
  expect(parseStretchTrailer(t.slice('Forge-Stretch: '.length))).toEqual({ ...s, reason: 'replayed after a sync' })
  expect(parseStretchTrailer('not a stretch')).toBe(null)
})
