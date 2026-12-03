// Forge's own types: what it counts and what it reports about each peer.
// Forge keeps nothing in $.state.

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
