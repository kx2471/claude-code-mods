import { atom, read, update } from 'claude-code'

/** @typedef {import('../types').ClaudeItem} ClaudeItem */
/** @typedef {import('../types').Eta} Eta */
/** @typedef {import('claude-code').EngineInterface} Dollar */

/** @type {Eta} */
const NO_ETA = {
  workMs: 0,
  isMain: false,
  isRunning: false,
  runningSince: 0,
  basis: '',
  startedAt: 0,
  baseDone: 0,
  done: 0,
  lastDoneAt: 0,
  paceMs: 0,
}
const etaAtom = atom({ plugin: 'todo-panel', key: 'eta' }, NO_ETA)
/** @type {import('../types').BackgroundItem[]} */
const NO_BACKGROUND = []
const backgroundAtom = atom({ plugin: 'todo-panel', key: 'background' }, NO_BACKGROUND)

const MINUTE = 60000

/**
 * Time Claude spent working, in milliseconds: while a turn of the main
 * conversation or an agent or shell it started runs, added up, so the wait
 * for the person with nothing running does not count against the list.
 *
 * @param {Eta} eta
 * @param {number} now
 */
const workNow = (eta, now) => eta.workMs + (eta.isRunning ? Math.max(0, now - eta.runningSince) : 0)

/**
 * The list the estimate follows: Claude's own while it has items open, else
 * Haiku's plan while that does. A finished list of Claude's left among the
 * done items does not hide a plan that is under way.
 *
 * @param {readonly ClaudeItem[]} items
 * @returns {{ basis: Eta['basis'], open: number, done: number }}
 */
function basisOf(items) {
  const own = items.filter(item => item.source === 'todo' || item.source === 'task')
  const plan = items.filter(item => item.source === 'plan')
  const isOpen = (/** @type {ClaudeItem} */ item) => item.status !== 'completed'
  const basis = own.some(isOpen) ? 'own' : plan.some(isOpen) ? 'plan' : ''
  const set = basis === 'own' ? own : basis === 'plan' ? plan : []
  const done = set.filter(item => !isOpen(item)).length
  return { basis, open: set.length - done, done }
}

// Where the pace learned from past lists is kept, across sessions.
const PACE_KEY = 'pace'
// A step counts towards the pace only between these: quicker is bookkeeping
// (a list sent with items already ticked), slower is a break taken mid-work.
const PACE_MIN_MS = 5000
const PACE_MAX_MS = 2 * 60 * 60 * 1000
// How much a new step moves the learned pace.
const PACE_WEIGHT = 0.3

/**
 * Puts the pace learned in earlier sessions back, for the estimate before a
 * new list's first item is done.
 *
 * @param {Dollar} $
 */
export async function loadPace($) {
  try {
    /** @type {any} */
    const kept = await $.store.get(PACE_KEY)
    const msPerItem = Number(kept?.msPerItem)
    if (!(msPerItem > 0)) return
    await update($, etaAtom, eta => ((eta.paceMs || 0) > 0 ? eta : { ...eta, paceMs: msPerItem }))
  } catch {
    // No pace yet: the estimate waits for the first item.
  }
}

/** @param {Dollar} $ */
async function nowOf($) {
  try {
    return await $.clock.now()
  } catch {
    return undefined
  }
}

// While work runs, the panel is redrawn on this beat as well as on every
// change, so the estimate and the running times move during a long call too.
const BEAT_MS = 30000
/** @type {import('claude-code').Timer | undefined} */
let beat

/** @param {Dollar} $ @param {boolean} isOn */
function setBeat($, isOn) {
  if (isOn === (beat !== undefined)) return
  beat?.cancel()
  beat = undefined
  if (!isOn) return
  try {
    beat = $.clock.every(BEAT_MS, () => $.ui.invalidate('ui.render'))
  } catch {
    // The panel still moves on each change.
  }
}

/**
 * Starts or stops the work clock: it runs while the main conversation's turn
 * does, or any agent or background shell is still running.
 *
 * @param {Dollar} $
 * @param {boolean} [isMain] the main turn started (true) or ended (false); left
 *   out when only the background work changed
 */
export async function syncWork($, isMain) {
  const background = await read($, backgroundAtom)
  const now = await nowOf($)
  let isBusy = false
  // Worked out on the value as it stands at the write, so a change landing
  // meanwhile (a tick from Haiku, the other half of a turn) is never undone.
  await update($, etaAtom, eta => {
    const main = isMain ?? eta.isMain
    isBusy = main || background.length > 0
    /** @type {Eta} */
    let next = eta.isMain === main ? eta : { ...eta, isMain: main }
    if (now !== undefined && isBusy && !eta.isRunning) next = { ...next, isRunning: true, runningSince: now }
    if (now !== undefined && !isBusy && eta.isRunning) {
      next = { ...next, workMs: workNow(eta, now), isRunning: false, runningSince: 0 }
    }
    return next
  })
  setBeat($, isBusy)
}

/**
 * Notes how far the list has come, each time Claude's items change: when it
 * started (work time), how many were done then, and when the last one was.
 * Each step done also teaches the pace kept for later lists.
 *
 * @param {Dollar} $
 * @param {readonly ClaudeItem[]} items
 */
export async function trackProgress($, items) {
  const now = await nowOf($)
  if (now === undefined) return
  const { basis, open, done } = basisOf(items)
  let learned = 0
  const eta = await update($, etaAtom, eta => {
    const at = workNow(eta, now)
    const pace = eta.paceMs || 0
    // Items done since the last change, the list's last ones included. Claude
    // often ticks several at once: they share the time between.
    const step = eta.basis === basis || (open === 0 && eta.basis !== '') ? done - eta.done : 0
    const perItem = step > 0 ? (at - eta.lastDoneAt) / step : 0
    learned = perItem >= PACE_MIN_MS && perItem <= PACE_MAX_MS ? perItem : 0
    const paceMs = learned > 0 ? (pace > 0 ? pace * (1 - PACE_WEIGHT) + learned * PACE_WEIGHT : learned) : pace
    if (open === 0) return { ...eta, basis: '', startedAt: 0, baseDone: 0, done: 0, lastDoneAt: 0, paceMs }
    // Another list, or the same kind sent again with fewer done: a fresh start.
    if (eta.basis !== basis || done < eta.done) {
      return { ...eta, basis, startedAt: at, baseDone: done, done, lastDoneAt: at, paceMs }
    }
    if (done > eta.done) return { ...eta, done, lastDoneAt: at, paceMs }
    return eta
  })
  if (learned > 0) {
    try {
      await $.store.set(PACE_KEY, { msPerItem: Math.round(eta.paceMs) })
    } catch {
      // Kept for this session only.
    }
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
  const pace = eta.paceMs || 0
  // Before this list's first item is done, the pace of earlier lists stands in.
  if (doneSince < 1 && pace <= 0) return '예상 종료: 첫 항목이 끝나면 계산합니다'
  const perItem = doneSince >= 1 ? (eta.lastDoneAt - eta.startedAt) / doneSince : pace
  const left = perItem * open - (workNow(eta, now) - eta.lastDoneAt)
  if (left < 0) return '예상 종료: 예상보다 늦어지는 중'
  if (left < MINUTE) return '예상 종료: 곧'
  const said = `예상 종료 ${clockTime(now + left)} · ${spoken(Math.ceil(left / MINUTE))}`
  return doneSince >= 1 ? said : `${said} (지난 속도 기준)`
}
