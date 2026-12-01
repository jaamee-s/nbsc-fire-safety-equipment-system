// ---------------------------------------------------------------------------
// Offline mode (survey: "cannot be used without internet").
//
// 1. A copy of the equipment list is kept on the phone and refreshed while
//    online, so scanning still finds a unit without signal.
// 2. A copy of the signed-in person's dashboard (their job orders, due units,
//    numbers) is kept too, so without signal they still see their tasks.
// 3. An inspection submitted without signal is kept on the phone (the
//    waiting list) and sent by itself when the signal is back: when the app
//    opens, when it comes back to the screen, and every 30 seconds. A
//    technician's "Working on it" / "Repaired" update waits the same way.
// 4. The database stamps a record with the time it arrives, so the real
//    time is written into its notes.
// Everything is stored with AsyncStorage, on this phone only.
// ---------------------------------------------------------------------------
import AsyncStorage from '@react-native-async-storage/async-storage'
import { supabase } from './supabase'

const EQUIPMENT_KEY = 'firescan-offline-equipment'
const QUEUE_KEY = 'firescan-offline-queue'

// "No signal" errors, in every wording the phone gives: React Native's
// "Network request failed", Android's "fetch failed: java.net.
// UnknownHostException: Unable to resolve host ... No address associated with
// hostname", connection resets / refusals and timeouts.
const NETWORK_PATTERN =
  /network request failed|failed to fetch|fetch failed|network ?error|timed out|timeout|no connection|unable to resolve host|unknownhost|no address associated|enotfound|econnrefused|econnreset|econnaborted|socket|connection (refused|reset|abort|closed)|unreachable|no internet/i

export function isNetworkMessage(message) {
  return NETWORK_PATTERN.test(message || '')
}

export function isNetworkError(err) {
  return isNetworkMessage(err?.message || String(err || ''))
}

/* ------------------------------ Signal check ------------------------------ */

// Without signal, every request through the Supabase client first tries to
// renew the sign-in (the token lasts an hour) and keeps retrying for up to
// 30 seconds, one request after another, so a dashboard took minutes to
// give up. So the app first asks the server one quick question (at most a
// few seconds) and, with no answer, skips the server and uses the copies
// saved on this phone right away.
const HEALTH_URL = `${process.env.EXPO_PUBLIC_SUPABASE_URL}/auth/v1/health`
const API_KEY = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY
const CHECK_TIMEOUT_MS = 4000
// How long an answer is trusted. "No signal" is re-checked sooner so the
// app notices quickly when the signal is back.
const ONLINE_FOR_MS = 15000
const OFFLINE_FOR_MS = 5000

let signal = { online: true, at: 0 }
let checking = null
const signalListeners = new Set()

function setSignal(online) {
  const changed = signal.online !== online
  signal = { online, at: Date.now() }
  if (changed) {
    // While offline, stop the background sign-in renewal (it only retries
    // and holds up other requests); start it again when the signal is back.
    try {
      if (online) supabase.auth.startAutoRefresh()
      else supabase.auth.stopAutoRefresh()
    } catch {
      // Older client without these: nothing to do.
    }
    signalListeners.forEach((fn) => fn(online))
  }
}

// True when the server answers. Any answer counts, even an error page.
export async function hasSignal() {
  const fresh = Date.now() - signal.at < (signal.online ? ONLINE_FOR_MS : OFFLINE_FOR_MS)
  if (fresh) return signal.online
  if (!checking) {
    checking = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
      try {
        await fetch(HEALTH_URL, { headers: { apikey: API_KEY }, signal: controller.signal })
        setSignal(true)
      } catch {
        setSignal(false)
      } finally {
        clearTimeout(timer)
        checking = null
      }
      return signal.online
    })()
  }
  return checking
}

// A request just failed for lack of signal: skip the server for a moment.
export function noteNoSignal() {
  setSignal(false)
}

// Tells `fn(online)` whenever the signal comes or goes. Returns a stop function.
export function watchSignal(fn) {
  signalListeners.add(fn)
  return () => signalListeners.delete(fn)
}

/* ------------------------------ Signed-in account ----------------------------- */

const ACCOUNT_KEY = 'firescan-offline-account'

// Who is signed in now. Everything put on a waiting list is tagged with it,
// so it is only ever sent under the account that did the work.
let currentOwner = null

// Remembers who is signed in (id, name, role), so opening the app without
// signal keeps them signed in instead of showing the login screen.
export async function rememberAccount(account) {
  currentOwner = account ? account.id : null
  try {
    if (account) await AsyncStorage.setItem(ACCOUNT_KEY, JSON.stringify(account))
    else await AsyncStorage.removeItem(ACCOUNT_KEY)
  } catch {
    // Nothing to do: the next sign-in saves it again.
  }
}

// The remembered account, but only while this phone still holds that
// person's login (the auth library keeps it under a key ending in
// "-auth-token"). userId, when known, must match too.
export async function rememberedAccount(userId = null) {
  try {
    const raw = await AsyncStorage.getItem(ACCOUNT_KEY)
    if (!raw) return null
    const account = JSON.parse(raw)
    if (userId && account.id !== userId) return null
    const keys = await AsyncStorage.getAllKeys()
    const tokenKey = keys.find((k) => k.endsWith('-auth-token'))
    if (!tokenKey) return null
    const token = await AsyncStorage.getItem(tokenKey)
    if (!token || !token.includes(account.id)) return null
    currentOwner = account.id
    return account
  } catch {
    return null
  }
}

/* ------------------------------ Equipment copy ----------------------------- */

// Saves the equipment list on the phone. Quietly does nothing without signal.
export async function refreshEquipmentCopy() {
  try {
    // Checked first: on weak signal the request could otherwise hold up the
    // inspector's own requests behind the sign-in renewal retries.
    if (!(await hasSignal())) return false
    const { data, error } = await supabase
      .from('equipment')
      .select(
        'id, equipment_code, equipment_type, qr_code, building_id, exact_location, expiration_date, current_status, description, buildings ( building_name )'
      )
    if (error || !data) return false
    await AsyncStorage.setItem(EQUIPMENT_KEY, JSON.stringify({ savedAt: new Date().toISOString(), items: data }))
    return true
  } catch {
    return false
  }
}

// The saved copy of one unit, by its QR code or equipment code, or null.
export async function findInEquipmentCopy(code) {
  try {
    const raw = await AsyncStorage.getItem(EQUIPMENT_KEY)
    if (!raw) return null
    const { savedAt, items } = JSON.parse(raw)
    const c = (code || '').trim().toUpperCase()
    const hit = (items || []).find(
      (e) => (e.qr_code || '').trim().toUpperCase() === c || (e.equipment_code || '').trim().toUpperCase() === c
    )
    return hit ? { ...hit, _offline: true, _savedAt: savedAt } : null
  } catch {
    return null
  }
}

/* ------------------------------ Dashboard copy ----------------------------- */

const DASHBOARD_KEY = 'firescan-offline-dashboard'

// Saves the dashboard parts ({ main, stats, assignments, overview }) for this
// account, with the time they were saved.
export async function saveDashboardCopy(accountId, parts) {
  if (!accountId) return
  try {
    await AsyncStorage.setItem(
      `${DASHBOARD_KEY}-${accountId}`,
      JSON.stringify({ ...parts, savedAt: new Date().toISOString() })
    )
  } catch {
    // Phone storage full or unavailable: the live dashboard still works.
  }
}

// The saved dashboard of this account, or null.
export async function loadDashboardCopy(accountId) {
  if (!accountId) return null
  try {
    const raw = await AsyncStorage.getItem(`${DASHBOARD_KEY}-${accountId}`)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

// Deletes every saved dashboard (on sign-out, so the next person to sign in
// on this phone never sees someone else's tasks).
export async function forgetDashboardCopies() {
  try {
    const keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith(DASHBOARD_KEY))
    if (keys.length) await AsyncStorage.multiRemove(keys)
  } catch {
    // Nothing to do.
  }
}

/* ------------------------------ Waiting lists ----------------------------- */

const REPAIR_QUEUE_KEY = 'firescan-offline-repairs'
const listeners = { [QUEUE_KEY]: new Set(), [REPAIR_QUEUE_KEY]: new Set() }

async function readQueue(key = QUEUE_KEY) {
  try {
    return JSON.parse((await AsyncStorage.getItem(key)) || '[]')
  } catch {
    return []
  }
}

// Only the signed-in person's own items (older items have no owner).
function mine(list) {
  return list.filter((x) => !x.owner || x.owner === currentOwner)
}

// Every change to a waiting list goes through here, one at a time, and
// always starts from what is stored now. Without this, saving a new
// inspection while the list was being sent could be overwritten by the
// sender and lost.
const locks = {}
function changeQueue(key, change) {
  const run = (locks[key] || Promise.resolve()).then(async () => {
    const list = change(await readQueue(key))
    await AsyncStorage.setItem(key, JSON.stringify(list))
    const shown = mine(list)
    listeners[key].forEach((fn) => fn(shown))
    return list
  })
  locks[key] = run.catch(() => {})
  return run
}

function watch(key, fn) {
  listeners[key].add(fn)
  readQueue(key).then((list) => fn(mine(list)))
  return () => listeners[key].delete(fn)
}

// Tells `fn` the waiting list now and whenever it changes. Returns a stop function.
export function watchQueue(fn) {
  return watch(QUEUE_KEY, fn)
}

function stamp(text, at, what) {
  const when = new Date(at).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
  const line = `${what} offline on ${when}; sent when the signal came back.`
  return text && text.trim() ? `${text.trim()}\n${line}` : line
}

function stampNotes(notes, at) {
  return stamp(notes, at, 'Inspected')
}

function newItem(label, args, at) {
  return {
    id: `${at}-${Math.random().toString(36).slice(2, 8)}`,
    savedAt: at,
    owner: currentOwner,
    label,
    args,
    error: null
  }
}

// Keeps an inspection on the phone to send later. `args` are the
// submitInspection arguments; `label` is shown in the waiting list.
// args.inspectedAt, when given, is the time of the first try (kept, so the
// sender can tell whether that first try reached the database after all).
export async function queueInspection(args, label) {
  const at = args.inspectedAt || new Date().toISOString()
  await changeQueue(QUEUE_KEY, (list) => [
    ...list,
    // inspectedAt: the real time, saved by the database (migration 026).
    newItem(label, { ...args, inspectedAt: at, inspectionNotes: stampNotes(args.inspectionNotes, at) }, at)
  ])
}

const sending = {}

// Sends a waiting list, oldest first, with `send(args)`. Only the signed-in
// person's own items are sent. Stops at the first one that fails for lack
// of signal. One the database refuses (e.g. the unit was retired meanwhile)
// is kept with the reason, so the person sees it and can remove it.
// Returns how many were sent.
async function sendList(key, send) {
  if (sending[key]) return 0
  sending[key] = true
  let sent = 0
  try {
    const list = mine(await readQueue(key))
    for (const item of list) {
      if (item.error) continue
      try {
        await send(item.args)
        await changeQueue(key, (now) => now.filter((x) => x.id !== item.id))
        sent += 1
      } catch (err) {
        if (isNetworkError(err)) break
        const reason = err.message || String(err)
        await changeQueue(key, (now) => now.map((x) => (x.id === item.id ? { ...x, error: reason } : x)))
      }
    }
  } finally {
    sending[key] = false
  }
  return sent
}

// Sends the waiting inspections with `send(args)`.
export function sendQueue(send) {
  return sendList(QUEUE_KEY, send)
}

// Removes one waiting inspection (one the database refused).
export async function removeQueued(id) {
  await changeQueue(QUEUE_KEY, (list) => list.filter((x) => x.id !== id))
}

// How many of the signed-in person's items are still waiting to be sent
// (asked before logging out).
export async function waitingCount() {
  const [a, b] = await Promise.all([readQueue(QUEUE_KEY), readQueue(REPAIR_QUEUE_KEY)])
  return mine(a).filter((x) => !x.error).length + mine(b).filter((x) => !x.error).length
}

/* --------------------------- Technician updates --------------------------- */

// Keeps a technician's "Working on it" / "Repaired" update on the phone to
// send later. args: { actionId, status, note }; label is shown in the list.
export async function queueRepairUpdate(args, label) {
  const at = new Date().toISOString()
  await changeQueue(REPAIR_QUEUE_KEY, (list) => [
    ...list,
    newItem(
      label,
      {
        ...args,
        // The real time goes in the note, because the database stamps the
        // repair with the time it arrives.
        note: args.status === 'repaired' ? stamp(args.note, at, 'Marked repaired') : args.note
      },
      at
    )
  ])
}

export function watchRepairQueue(fn) {
  return watch(REPAIR_QUEUE_KEY, fn)
}

export function sendRepairQueue(send) {
  return sendList(REPAIR_QUEUE_KEY, send)
}

export async function removeQueuedRepair(id) {
  await changeQueue(REPAIR_QUEUE_KEY, (list) => list.filter((x) => x.id !== id))
}

/* ------------------------------ Small saved values ------------------------------ */

// Small things the screens show (my leave dates, my Unavailable reason),
// saved under the dashboard copy's name so signing out deletes them too.
export async function saveValue(name, value) {
  try {
    await AsyncStorage.setItem(`${DASHBOARD_KEY}-${name}`, JSON.stringify(value))
  } catch {
    // Not saved: the live value still works.
  }
}

// The saved value, or `fallback` when there is none.
export async function savedValue(name, fallback = null) {
  try {
    const raw = await AsyncStorage.getItem(`${DASHBOARD_KEY}-${name}`)
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}
