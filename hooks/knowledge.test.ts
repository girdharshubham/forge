import { expect, test } from 'claude-code/testing'

import { chunks, entryProblem, isEntryPath, parseReply, renderIndex, transcriptText } from './knowledge'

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

function engine(on: any, files: Map<string, File>, replies: Reply[], seen: { prompts: string[]; logs: string[]; order: string[]; asks: string[] }, answer?: string, now = NOW) {
  memoryFs(on, files)
  on('clock.now', () => ({ value: now }))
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

const fresh = () => ({ prompts: [] as string[], logs: [] as string[], order: [] as string[], asks: [] as string[] })

const initialised = () =>
  new Map<string, File>([
    ['knowledge/INDEX.md', { text: renderIndex([]), version: 1 }],
    ['knowledge/systems/.gitkeep', { text: '', version: 1 }],
  ])

const reply = (changes: { path: string; content: string }[], notes: string[] = []) => JSON.stringify({ changes, notes })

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

test('/forge init creates the layout once and leaves an existing index alone', async ($, on) => {
  const files = new Map<string, File>()
  engine(on, files, [], fresh())
  const first = await $.command.run({ command: 'forge', args: 'init' } as never)
  expect((first as { text: string }).text).toContain('knowledge/INDEX.md')
  for (const folder of ['systems', 'environments', 'people', 'processes', 'decisions', 'open']) expect(files.has(`knowledge/${folder}/.gitkeep`)).toBe(true)
  expect(files.get('knowledge/.gitignore')?.text).toBe('.pending.json\n')
  expect(files.get('knowledge/INDEX.md')?.text).toContain('No entries yet.')

  files.set('knowledge/INDEX.md', { text: '# kept\n', version: 7 })
  const again = await $.command.run({ command: 'forge', args: 'init' } as never)
  expect((again as { text: string }).text).toContain('already set up')
  expect(files.get('knowledge/INDEX.md')?.text).toBe('# kept\n')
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

// ---------------------------------------------------------------- session end and /forge-capture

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

test('/forge-capture captures a pending stretch from its transcript and clears it', async ($, on) => {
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
  const release = `---\ntype: process\nname: release\nsummary: How a release is approved\nlinks: []\nsource: session ${DAY}\nverified:\n---\n\n- A release needs two approvals.\n`
  engine(on, files, [reply([{ path: 'processes/release.md', content: release }], ['added processes/release.md']), reply([])], seen)
  const out = await $.command.run({ command: 'forge-capture', args: '' } as never)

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
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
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
