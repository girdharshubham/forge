import { expect, test } from 'claude-code/testing'

const NOW = Date.parse('2026-10-23T12:19:00Z')

const pause = (ms: number) => new Promise<void>(r => (globalThis as unknown as { setTimeout: (f: () => void, n: number) => void }).setTimeout(r, ms))

test('/forge, /forge help and an unknown word list the commands', async ($, on) => {
  const registered: { name: string; argumentHint?: string }[] = []
  on('command.register', (_, e) => {
    registered.push(e)

    return { value: { command: e.name } }
  })
  on('clock.now', () => ({ value: NOW }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: 'offline', isStdoutTruncated: false, isStderrTruncated: false } }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(registered.map(r => r.name)).toEqual(['forge'])
  expect(registered[0]?.argumentHint).toBe('[help|init|capture|check|review|revert|sync]')
  for (const args of ['', 'help']) {
    const out = (await $.command.run({ command: 'forge', args } as never)) as { text: string }
    for (const word of ['init', 'capture', 'check', 'review [commit]', 'revert <commit>', 'sync', 'sync add', 'sync list', 'sync remove']) expect(out.text).toContain(`/forge ${word}`)
    expect(out.text).not.toContain('/forge refresh')
    expect(out.text).not.toContain('/forge demo')
  }
  const unknown = (await $.command.run({ command: 'forge', args: 'refresh' } as never)) as { text: string }
  expect(unknown.text).toContain('Forge: there is no /forge refresh.')
  expect(unknown.text).toContain('/forge capture')
})

test('Forge opens no pane, sets no timer and runs no gh', async ($, on) => {
  let opened = 0
  let timers = 0
  const commands: string[] = []
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => {
    opened += 1

    return { value: { isPlaced: true } }
  })
  on('clock.every', () => {
    timers += 1

    return { deny: 'counted' }
  })
  on('clock.now', () => ({ value: NOW }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    commands.push(e.argv.join(' '))

    return { value: { exitCode: 1, stdout: '', stderr: 'offline', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await pause(50)

  expect(opened).toBe(0)
  expect(timers).toBe(0)
  expect(commands.some(c => c.startsWith('gh '))).toBe(false)
})
