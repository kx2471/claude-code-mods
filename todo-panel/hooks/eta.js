import { atom, read, update } from 'claude-code'

/** @typedef {import('../types').ClaudeItem} ClaudeItem */
/** @typedef {import('../types').Eta} Eta */
/** @typedef {import('claude-code').EngineInterface} Dollar */

/** @type {Eta} */
const NO_ETA = { workMs: 0, isRunning: false, runningSince: 0, basis: '', startedAt: 0, baseDone: 0, done: 0, lastDoneAt: 0 }
const etaAtom = atom({ plugin: 'todo-panel', key: 'eta' }, NO_ETA)

const MINUTE = 60000

/**
 * Time Claude spent working, in milliseconds: the turns of the main
 * conversation added up, so the wait for the person between turns does not
 * count against the list.
 *
 * @param {Eta} eta
 * @param {number} now
 */
const workNow = (eta, now) => eta.workMs + (eta.isRunning ? Math.max(0, now - eta.runningSince) : 0)

/**
 * The list the estimate follows: Claude's own when it has one, else Haiku's plan.
 *
 * @param {readonly ClaudeItem[]} items
 * @returns {{ basis: Eta['basis'], open: number, done: number }}
 */
function basisOf(items) {
  const own = items.filter(item => item.source === 'todo' || item.source === 'task')
  const set = own.length > 0 ? own : items.filter(item => item.source === 'plan')
  const done = set.filter(item => item.status === 'completed').length
  return { basis: own.length > 0 ? 'own' : set.length > 0 ? 'plan' : '', open: set.length - done, done }
}

/** @param {Dollar} $ */
async function nowOf($) {
  try {
    return await $.clock.now()
  } catch {
    return undefined
  }
}

/**
 * A main-conversation turn started or ended: the work clock runs only between.
 *
 * @param {Dollar} $
 * @param {boolean} isRunning
 */
export async function workRunning($, isRunning) {
  const now = await nowOf($)
  if (now === undefined) return
  await update($, etaAtom, eta =>
    isRunning
      ? eta.isRunning ? eta : { ...eta, isRunning: true, runningSince: now }
      : eta.isRunning ? { ...eta, workMs: workNow(eta, now), isRunning: false, runningSince: 0 } : eta)
}

/**
 * Notes how far the list has come, each time Claude's items change: when it
 * started (work time), how many were done then, and when the last one was.
 *
 * @param {Dollar} $
 * @param {readonly ClaudeItem[]} items
 */
export async function trackProgress($, items) {
  const now = await nowOf($)
  if (now === undefined) return
  const { basis, open, done } = basisOf(items)
  const eta = await read($, etaAtom)
  const at = workNow(eta, now)
  /** @type {Eta} */
  let next = eta
  if (open === 0) {
    next = { ...eta, basis: '', startedAt: 0, baseDone: 0, done: 0, lastDoneAt: 0 }
  } else if (eta.basis !== basis) {
    next = { ...eta, basis, startedAt: at, baseDone: done, done, lastDoneAt: at }
  } else if (done > eta.done) {
    next = { ...eta, done, lastDoneAt: at }
  } else if (done < eta.done) {
    next = { ...eta, done, baseDone: Math.min(eta.baseDone, done) }
  }
  if (Object.keys(next).some(key => next[/** @type {keyof Eta} */ (key)] !== eta[/** @type {keyof Eta} */ (key)])) {
    await update($, etaAtom, () => next)
  }
}

/** @param {number} minutes */
const spoken = minutes =>
  minutes >= 60 ? `약 ${Math.floor(minutes / 60)}시간${minutes % 60 ? ` ${minutes % 60}분` : ''} 남음` : `약 ${minutes}분 남음`

/** @param {number} ms */
const clockTime = ms => {
  const at = new Date(ms)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

/**
 * The estimate as the panel says it, or null when there is none to give:
 * no turn running, or nothing left on the list.
 *
 * From the pace so far: the work time per item done since the list went up,
 * times the items left, less the time already spent on the current one.
 *
 * @param {Dollar} $
 * @param {readonly ClaudeItem[]} items
 * @returns {Promise<string | null>}
 */
export async function etaLine($, items) {
  const eta = await read($, etaAtom)
  const { basis, open } = basisOf(items)
  if (!eta.isRunning || basis === '' || basis !== eta.basis || open === 0) return null
  const now = await nowOf($)
  if (now === undefined) return null
  const doneSince = eta.done - eta.baseDone
  if (doneSince < 1) return '예상 종료: 첫 항목이 끝나면 계산합니다'
  const perItem = (eta.lastDoneAt - eta.startedAt) / doneSince
  const left = perItem * open - (workNow(eta, now) - eta.lastDoneAt)
  if (left < 0) return '예상 종료: 예상보다 늦어지는 중'
  if (left < MINUTE) return '예상 종료: 곧'
  return `예상 종료 ${clockTime(now + left)} · ${spoken(Math.ceil(left / MINUTE))}`
}
