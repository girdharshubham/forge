import type { EngineInterface, Register } from 'claude-code'

import {
  endKnowledge,
  knowledgeCommand,
  onCompact,
  onCompactFailed,
  onLoad,
  onLoadFailed,
  onPromptContext,
  onPromptSubmit,
  onToolCall,
  onTurnComplete,
  startKnowledge,
} from './knowledge'

type Api = EngineInterface

// /forge and /forge help.
const HELP = [
  'Forge keeps what is known about this project in knowledge/, and brings it into the conversation.',
  '',
  'Commands:',
  '  /forge help             this list',
  '  /forge init             set up knowledge/ in this project, or rebuild its index',
  '  /forge capture          capture knowledge from this conversation now',
  '  /forge check            check knowledge/: entries, problems, what is not captured, hit counts, sync',
  '  /forge review [commit]  list the captures since your last review, or show one',
  '  /forge revert <commit>  undo a capture',
  '  /forge sync             sync knowledge/ with your other computers now',
  '  /forge sync add <user>@<host>:<path> [name]',
  '                          add a computer to sync with; on a new computer, copy its knowledge/',
  '  /forge sync list        each computer and how its last sync went',
  '  /forge sync remove <name>',
  '                          stop syncing with a computer',
].join('\n')

// This computer's time zone, for the dates captures write: the runtime's own,
// else the zone /etc/localtime points at, else UTC.
async function computerZone($: Api): Promise<string> {
  let zone = ''
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  } catch {
    zone = ''
  }
  if (zone === '' || zone === 'UTC' || zone === 'Etc/UTC') {
    const link = await $.process.run(['readlink', '/etc/localtime']).catch(() => undefined)
    const found = link?.exitCode === 0 ? /zoneinfo\/(.+)$/.exec(link.stdout.trim()) : null
    if (found?.[1]) zone = found[1]
  }

  return zone || 'UTC'
}

export const register: Register = (on, options) => {
  const zoneOption = String(options.timeZone ?? '').trim()

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'forge',
      description: 'Forge, the knowledge layer: /forge help lists the commands',
      argumentHint: '[help|init|capture|check|review|revert|sync]',
    })
    await startKnowledge($, zoneOption || (await computerZone($).catch(() => 'UTC')))

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await endKnowledge($)

    return next(e)
  })

  // One command, /forge <word>: no word or help lists them, and so does an unknown one.
  on('command.run', { command: 'forge' }, async ($, e) => {
    const word = e.args.trim().split(/\s+/)[0] ?? ''
    if (word === '' || word === 'help') return { text: HELP }
    const answer = await knowledgeCommand($, e.args)
    if (answer !== null) return { text: answer }

    return { text: `Forge: there is no /forge ${word}.\n\n${HELP}` }
  })

  // The index in the context, the entries each message and tool result refers
  // to, and a capture before every compaction and swap.
  on('prompt.context', onPromptContext)
  on('prompt.submit', onPromptSubmit)
  on('tool.call', onToolCall)
  on('turn.complete', onTurnComplete)
  on('session.compact', onCompact).catch(onCompactFailed)
  on('session.load', onLoad).catch(onLoadFailed)
}
