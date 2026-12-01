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

// Remembers who is signed in (id, name, role), so opening the app without
// signal keeps them signed in instead of showing the login screen.
export async function rememberAccount(account) {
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
    return account
  } catch {
    return null
  }
}

/* ------------------------------ Equipment copy ----------------------------- */

// Saves the equipment list on the phone. Quietly does nothing without signal.
export async function refreshEquipmentCopy() {
  try {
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

async function writeQueue(list, key = QUEUE_KEY) {
  await AsyncStorage.setItem(key, JSON.stringify(list))
  listeners[key].forEach((fn) => fn(list))
}

function watch(key, fn) {
  listeners[key].add(fn)
  readQueue(key).then(fn)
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

// Keeps an inspection on the phone to send later. `args` are the
// submitInspection arguments; `label` is shown in the waiting list.
export async function queueInspection(args, label) {
  const list = await readQueue()
  const at = new Date().toISOString()
  list.push({
    id: `${at}-${Math.random().toString(36).slice(2, 8)}`,
    savedAt: at,
    label,
    // inspectedAt: the real time, saved by the database (migration 026).
    args: { ...args, inspectedAt: at, inspectionNotes: stampNotes(args.inspectionNotes, at) },
    error: null
  })
  await writeQueue(list)
}

const sending = {}

// Sends a waiting list, oldest first, with `send(args)`. Stops at the first
// one that fails for lack of signal. One the database refuses (e.g. the unit
// was retired meanwhile) is kept with the reason, so the person sees it and
// can remove it. Returns how many were sent.
async function sendList(key, send) {
  if (sending[key]) return 0
  sending[key] = true
  let sent = 0
  try {
    let list = await readQueue(key)
    for (const item of [...list]) {
      if (item.error) continue
      try {
        await send(item.args)
        list = list.filter((x) => x.id !== item.id)
        sent += 1
        await writeQueue(list, key)
      } catch (err) {
        if (isNetworkError(err)) break
        list = list.map((x) => (x.id === item.id ? { ...x, error: err.message || String(err) } : x))
        await writeQueue(list, key)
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
  await writeQueue((await readQueue()).filter((x) => x.id !== id))
}

/* --------------------------- Technician updates --------------------------- */

// Keeps a technician's "Working on it" / "Repaired" update on the phone to
// send later. args: { actionId, status, note }; label is shown in the list.
export async function queueRepairUpdate(args, label) {
  const list = await readQueue(REPAIR_QUEUE_KEY)
  const at = new Date().toISOString()
  list.push({
    id: `${at}-${Math.random().toString(36).slice(2, 8)}`,
    savedAt: at,
    label,
    args: {
      ...args,
      // The real time goes in the note, because the database stamps the
      // repair with the time it arrives.
      note: args.status === 'repaired' ? stamp(args.note, at, 'Marked repaired') : args.note
    },
    error: null
  })
  await writeQueue(list, REPAIR_QUEUE_KEY)
}

export function watchRepairQueue(fn) {
  return watch(REPAIR_QUEUE_KEY, fn)
}

export function sendRepairQueue(send) {
  return sendList(REPAIR_QUEUE_KEY, send)
}

export async function removeQueuedRepair(id) {
  await writeQueue((await readQueue(REPAIR_QUEUE_KEY)).filter((x) => x.id !== id), REPAIR_QUEUE_KEY)
}
