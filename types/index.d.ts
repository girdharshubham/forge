export type Ref = { text: string; url: string }
export type Status = 'WORKING' | 'WAITING' | 'BLOCKED' | 'DONE'
export type Agent = { title: string; status: Status; detail?: string; depth?: number; id?: string; address?: string }
export type Meeting = { time: string; title: string; minutes: number; note: string; isPast: boolean; startMs?: number; endMs?: number }
export type Day = { label: string; meetings: Meeting[] }
export type Task = { isDone: boolean; ref: Ref; title: string; source: string }
export type Ci = 'pass' | 'fail' | 'running' | 'none'
export type Pr = { ref: Ref; title: string; isDraft: boolean; repo: string; day: string; ci?: Ci; review?: string }
export type RepoIssues = { repo: string; count: number; epics: Ref[]; recent: Ref[] }

export type Board = {
  updated: string
  changed: string
  errors: string[]
  agents: Agent[]
  today: Day | null
  next: Day | null
  later: Day[]
  tasks: Task[]
  reviews: Pr[]
  prs: Pr[]
  issues: RepoIssues[]
  issueCount: number
  merged: Pr[]
  mergedUrl: string
  seed: number
  calendarNote?: string
}

/**
 * The knowledge folder as the pane shows it: whether the project has one, its
 * entries in all and per type, the stretches left without a capture, the last
 * capture's notes, and what a capture is doing (`isFailed` when it gave up).
 */
export type ForgeKnowledgeStatus = {
  hasFolder: boolean
  entries: number
  byType: { type: string; count: number }[]
  pending: { reason: string; atMs: number; isUnreadable: boolean }[]
  lastCapture: { atMs: number; notes: string[] } | null
  activity: string
  isFailed: boolean
  stats: ForgeKnowledgeStats
  peers: ForgePeerStatus[]
}

/**
 * How the last sync with one peer went: synced, not reachable, refused by SSH,
 * a conflict Forge cannot settle, or another failure, with when and why.
 */
export type ForgePeerStatus = {
  name: string
  state: 'synced' | 'unreachable' | 'refused' | 'conflict' | 'error'
  atMs: number
  detail: string
}

/**
 * How well entries reach the context, counted across sessions since `since`:
 * messages, those that referred to entries, entries attached by name, by the
 * model check and from tool output, and Claude's own reads of entries, with
 * those that were already attached.
 */
export type ForgeKnowledgeStats = {
  since: string
  messages: number
  withEntries: number
  byName: number
  byModel: number
  fromTools: number
  opened: number
  openedAttached: number
}

declare module 'claude-code' {
  interface PluginState {
    forge: { board: Shaped<Board>; subagents: Shaped<Agent[]>; now: Shaped<number>; githubHidden: Shaped<boolean>; fu: Shaped<number>; knowledge: Shaped<ForgeKnowledgeStatus> }
  }
}
