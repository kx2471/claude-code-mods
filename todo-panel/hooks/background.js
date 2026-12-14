import { atom, read, update } from 'claude-code'

import { syncWork } from './eta.js'
import { clean } from './ui.js'

/** @typedef {import('../types').BackgroundItem} BackgroundItem */
/** @typedef {import('claude-code').EngineInterface} Dollar */

/** @type {BackgroundItem[]} */
const NO_BACKGROUND = []
const backgroundAtom = atom({ plugin: 'todo-panel', key: 'background' }, NO_BACKGROUND)

// More than this many at once is a runaway; the oldest leave the panel.
const BACKGROUND_MAX = 20
// A shell whose notice never came (the session moved on without it) leaves
// after this long.
const SHELL_STALE_MS = 12 * 60 * 60 * 1000

/** @param {Dollar} $ */
async function nowOf($) {
  try {
    return await $.clock.now()
  } catch {
    return -1
  }
}

/**
 * Applies `change` to the running work and starts or stops the work clock.
 *
 * @param {Dollar} $
 * @param {(items: BackgroundItem[]) => BackgroundItem[]} change
 */
async function changeBackground($, change) {
  await update($, backgroundAtom, items => change([...items]).slice(-BACKGROUND_MAX))
  await syncWork($)
}

/**
 * A shell Claude left running in the background (or one the engine moved
 * there): it runs until its `<task-notification>` arrives.
 *
 * @param {Dollar} $
 * @param {string} id the background task's id
 * @param {string} text the call as the panel names it
 */
export async function shellStarted($, id, text) {
  const key = clean(id, 60)
  if (key === '') return
  const startedAt = await nowOf($)
  await changeBackground($, items => [
    ...items.filter(item => item.id !== key),
    { id: key, kind: 'shell', text: clean(text, 120), startedAt, calls: 0, last: '' },
  ])
}

/**
 * An agent's run started: a subagent the main conversation (or another agent)
 * handed work to, in the foreground or the background.
 *
 * @param {Dollar} $
 * @param {string} agentId
 * @param {string} prompt what the run begins with
 */
export async function agentStarted($, agentId, prompt) {
  const key = clean(agentId, 80)
  if (key === '') return
  let text = ''
  try {
    const found = (await $.agent.list()).find(agent => agent.id === agentId)
    text = clean(found?.description ?? '', 80)
  } catch {
    // Named by its prompt instead.
  }
  if (text === '') text = clean(prompt.split('\n').find(line => line.trim() !== '') ?? '', 80) || '작업'
  const startedAt = await nowOf($)
  await changeBackground($, items => {
    const known = items.find(item => item.id === key)
    return [
      ...items.filter(item => item.id !== key),
      known ? { ...known, text } : { id: key, kind: 'agent', text, startedAt, calls: 0, last: '' },
    ]
  })
}

/**
 * One tool call inside an agent's run: counted, and shown as its latest step.
 *
 * @param {Dollar} $
 * @param {string} agentId
 * @param {string} text the call as the panel names it
 */
export async function agentCalled($, agentId, text) {
  const key = clean(agentId, 80)
  if (!(await read($, backgroundAtom)).some(item => item.id === key)) return
  await update($, backgroundAtom, items =>
    items.map(item => (item.id === key ? { ...item, calls: item.calls + 1, last: clean(text, 120) } : item)))
}

/**
 * Work that ended: an agent's run completed, a task's notice came, or Claude
 * stopped it.
 *
 * @param {Dollar} $
 * @param {readonly string[]} ids
 */
export async function finished($, ids) {
  const keys = new Set(ids.map(id => clean(id, 80)))
  if (keys.size === 0) return
  if (!(await read($, backgroundAtom)).some(item => keys.has(item.id))) return
  await changeBackground($, items => items.filter(item => !keys.has(item.id)))
}

/**
 * Drops what can no longer be running: a shell whose notice is long overdue,
 * and an agent the engine no longer lists as running.
 *
 * @param {Dollar} $
 */
export async function pruneBackground($) {
  const items = await read($, backgroundAtom)
  if (items.length === 0) return
  const now = await nowOf($)
  /** @type {Set<string> | undefined} */
  let live
  try {
    live = new Set(
      (await $.agent.list())
        .filter(agent => agent.status === 'pending' || agent.status === 'running' || agent.status === 'waiting')
        .map(agent => agent.id))
  } catch {
    // Agents are left as they are.
  }
  const kept = items.filter(item =>
    item.kind === 'shell' ? now < 0 || item.startedAt < 0 || now - item.startedAt < SHELL_STALE_MS : live === undefined || live.has(item.id))
  if (kept.length !== items.length) await changeBackground($, () => kept)
}

/**
 * The task ids a turn's text reports as ended: each `<task-id>` of a
 * `<task-notification>` the engine starts a turn with.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function notifiedIds(text) {
  if (!text.includes('<task-notification')) return []
  return [...text.matchAll(/<task-id>\s*([^<\s]+)\s*<\/task-id>/g)].map(match => match[1] ?? '').filter(Boolean)
}
