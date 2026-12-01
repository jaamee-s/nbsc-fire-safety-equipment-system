import AsyncStorage from '@react-native-async-storage/async-storage'

import { supabase } from './supabase'
import {
  findInEquipmentCopy,
  forgetDashboardCopies,
  isNetworkError,
  hasSignal,
  isNetworkMessage,
  noteNoSignal,
  queueInspection,
  queueRepairUpdate,
  rememberAccount,
  rememberedAccount,
  saveValue,
  savedValue,
  sendQueue,
  sendRepairQueue
} from './offline'

// These MUST match the database check constraints exactly — lowercase with
// underscores. A mismatch is rejected by Postgres, not caught by the UI.
export const CONDITION_OPTIONS = ['functional', 'defective', 'for_disposal']

// Why a disposable fire extinguisher is reported "For disposal" (migration 026).
export const DISPOSAL_REASONS = ['Used / discharged', 'Past expiration date', 'Damaged or leaking']

// Why the code was typed instead of scanned (migration 026).
export const TYPED_REASONS = ['Sticker damaged or faded', 'Sticker missing', "QR code won't scan"]

export const ACTION_TYPES = [
  'repair',
  'replace',
  'battery_replacement',
  'refill',
  'inspection',
  'other'
]

export const PRIORITY_OPTIONS = ['low', 'medium', 'high', 'critical']

export const TYPE_LABELS = {
  fire_extinguisher: 'Fire Extinguisher',
  fire_alarm: 'Fire Alarm',
  sprinkler: 'Sprinkler',
  emergency_light: 'Emergency Light',
  smoke_detector: 'Smoke Detector'
}

export const ACTION_TYPE_LABELS = {
  repair: 'Repair',
  replace: 'Replace whole unit',
  battery_replacement: 'Battery Replacement',
  refill: 'Refill',
  inspection: 'Inspection',
  other: 'Other'
}

export const STATUS_LABELS = {
  functional: 'Functional',
  defective: 'Defective',
  for_repair: 'For Repair',
  for_replacement: 'Needs New Unit',
  expired: 'Expired',
  no_longer_in_service: 'No Longer in Service'
}

export const ROLE_LABELS = {
  inspector: 'Inspector',
  technician: 'Technician'
}

export const REPAIR_STATUS_LABELS = {
  assigned: 'Assigned',
  working: 'Working on it',
  repaired: 'Marked repaired'
}

// Equipment with one of these statuses has a reported defect that GSO has not
// resolved yet. It cannot be inspected again until GSO records the outcome and
// the unit is back to Functional. The database enforces the same rule.
export const OPEN_PROBLEM_STATUSES = ['defective', 'for_repair', 'for_replacement']

// Preset findings per equipment type, derived from the inspection flowcharts.
// Each one carries what it implies, so choosing a finding also sets a sensible
// action type and priority — the inspector can still override both.
export const FINDINGS_BY_TYPE = {
  fire_extinguisher: [
    { label: 'Gauge in red zone (low pressure)', action: 'refill', priority: 'high' },
    { label: 'Gauge in overcharge zone', action: 'refill', priority: 'medium' },
    { label: 'Safety seal or pin missing', action: 'repair', priority: 'high' },
    { label: 'Hose or nozzle damaged', action: 'repair', priority: 'high' },
    { label: 'Body corroded or dented', action: 'replace', priority: 'high' },
    { label: 'Past expiration date', action: 'replace', priority: 'high' },
    { label: 'Missing from location', action: 'replace', priority: 'critical' },
    { label: 'Obstructed or hard to reach', action: 'other', priority: 'medium' }
  ],
  smoke_detector: [
    { label: 'No response to test button', action: 'repair', priority: 'high' },
    { label: 'Battery dead or low', action: 'battery_replacement', priority: 'high' },
    { label: 'Fault light blinking', action: 'repair', priority: 'medium' },
    { label: 'Unit loose or dislodged', action: 'repair', priority: 'medium' },
    { label: 'Physically damaged', action: 'replace', priority: 'high' },
    { label: 'Missing from location', action: 'replace', priority: 'critical' }
  ],
  emergency_light: [
    { label: 'Does not light on test', action: 'repair', priority: 'high' },
    { label: 'Battery not holding charge', action: 'battery_replacement', priority: 'high' },
    { label: 'Bulb or LED busted', action: 'replace', priority: 'medium' },
    { label: 'Dim or flickering', action: 'repair', priority: 'medium' },
    { label: 'Physically damaged', action: 'replace', priority: 'high' },
    { label: 'Missing from location', action: 'replace', priority: 'critical' }
  ],
  fire_alarm: [
    { label: 'No sound on test', action: 'repair', priority: 'critical' },
    { label: 'Weak or intermittent sound', action: 'repair', priority: 'high' },
    { label: 'Pull station damaged', action: 'repair', priority: 'high' },
    { label: 'Panel or wiring fault', action: 'repair', priority: 'critical' },
    { label: 'Physically damaged', action: 'replace', priority: 'high' },
    { label: 'Missing from location', action: 'replace', priority: 'critical' }
  ],
  sprinkler: [
    { label: 'Head corroded', action: 'replace', priority: 'high' },
    { label: 'Head obstructed or blocked', action: 'other', priority: 'high' },
    { label: 'Leaking', action: 'repair', priority: 'critical' },
    { label: 'Painted over', action: 'replace', priority: 'high' },
    { label: 'Physically damaged', action: 'replace', priority: 'high' },
    { label: 'Low water pressure', action: 'repair', priority: 'critical' }
  ]
}

export const OTHER_FINDING = '__other__'

// ---------------------------------------------------------------------------
// Errors. Signal inside concrete buildings is unreliable, and the raw messages
// ("TypeError: Network request failed") mean nothing to someone standing in a
// stairwell. Turn them into something actionable.
// ---------------------------------------------------------------------------

const NO_CONNECTION = 'No connection. Check your signal and try again.'


function toError(prefix, err) {
  const message = err?.message || String(err)
  if (isNetworkMessage(message)) {
    noteNoSignal()
    return new Error(NO_CONNECTION)
  }
  return new Error(`${prefix}${message}`)
}

// Fails at once with "No connection" when the server can't be reached
// (offline.js hasSignal), instead of waiting minutes on retries.
async function requireSignal() {
  if (!(await hasSignal())) throw new Error(NO_CONNECTION)
}

// ---------------------------------------------------------------------------
// Accounts. Inspectors and technicians sign in with an account created by the
// GSO administrator. The role comes from the `profiles` table, the same table
// the web app uses.
//
// Needs lib/supabase.js to create the client with session storage, so the
// login survives closing the app (see the setup notes).
// ---------------------------------------------------------------------------

const MOBILE_ROLES = ['inspector', 'technician']

async function loadAccount(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, full_name, role')
    .eq('id', userId)
    .maybeSingle()

  if (error) throw toError('Could not load your account: ', error)
  if (!data) throw new Error('Your account is not set up yet. Please contact the GSO.')
  if (!MOBILE_ROLES.includes(data.role)) {
    await supabase.auth.signOut()
    throw new Error('This account is for the GSO web dashboard. Inspectors and technicians use the mobile app.')
  }
  return data
}

// Accounts the admin creates in the web app sign in with a username; it is
// stored as <username>@nbsc-firesafety.local (see migration 005).
const USERNAME_DOMAIN = '@nbsc-firesafety.local'

export async function signIn(login, password) {
  const typed = (login || '').trim()
  if (!typed || !password) throw new Error('Enter your username and password.')
  const cleanEmail = typed.includes('@') ? typed : typed.toLowerCase() + USERNAME_DOMAIN

  let result
  try {
    await requireSignal()
    result = await supabase.auth.signInWithPassword({ email: cleanEmail, password })
  } catch (err) {
    throw toError('Sign-in failed: ', err)
  }

  if (result.error) {
    if (/invalid login credentials/i.test(result.error.message)) {
      throw new Error('Wrong username or password.')
    }
    throw toError('Sign-in failed: ', result.error)
  }
  const account = await loadAccount(result.data.user.id)
  await rememberAccount(account)
  return account
}

// Returns the signed-in account, or null when nobody is signed in.
// Without signal it returns the account remembered on this phone (only
// while the phone still holds that person's login), so the app opens signed
// in; the server checks it again when the signal is back.
export async function restoreSession() {
  let result
  try {
    await requireSignal()
    result = await supabase.auth.getSession()
  } catch (err) {
    return isNetworkError(err) ? rememberedAccount() : null
  }
  const user = result?.data?.session?.user
  if (!user) {
    // An expired login can't be renewed without signal: keep the person in.
    return result?.error && isNetworkError(result.error) ? rememberedAccount() : null
  }
  try {
    const account = await loadAccount(user.id)
    await rememberAccount(account)
    return account
  } catch (err) {
    return isNetworkError(err) ? rememberedAccount(user.id) : null
  }
}

export async function signOut() {
  await rememberAccount(null)
  await forgetDashboardCopies()
  if (await hasSignal()) {
    try {
      await supabase.auth.signOut()
    } catch (err) {
      console.error('Sign-out failed:', err)
    }
  }
  // Without signal the library gives up (after retrying) and keeps the login
  // on the phone, so the person would be signed in again the next time the
  // app opens. Remove it from the phone directly.
  await forgetLoginOnPhone()
}

async function forgetLoginOnPhone() {
  try {
    const keys = (await AsyncStorage.getAllKeys()).filter((k) => /-auth-token(-code-verifier)?$/.test(k))
    if (keys.length) await AsyncStorage.multiRemove(keys)
  } catch {
    // Nothing more to do.
  }
}

export function onSignedOut(callback) {
  const { data } = supabase.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') callback()
  })
  return () => data.subscription.unsubscribe()
}

// ---------------------------------------------------------------------------
// QR lookup. The scanned value is just the equipment code — the record is
// fetched live, so a sticker stays correct after the unit moves or is refilled.
// Every unit has its own unique code, so one sticker is always one unit.
// ---------------------------------------------------------------------------

export async function findEquipmentByQrCode(scannedValue) {
  const code = (scannedValue || '').trim()
  if (!code) throw new Error('Empty code.')

  let result
  try {
    await requireSignal()
    result = await supabase.rpc('lookup_equipment', { p_code: code })
  } catch (err) {
    if (isNetworkError(err)) return offlineLookup(code)
    throw toError('Lookup failed: ', err)
  }

  const { data, error } = result
  if (error && isNetworkError(error)) return offlineLookup(code)
  if (error) throw toError('Lookup failed: ', error)
  if (!data) throw new Error(`No equipment found for "${code}".`)

  return data
}

// No signal: the copy of the equipment list saved on this phone (offline.js).
async function offlineLookup(code) {
  const saved = await findInEquipmentCopy(code)
  if (saved) return saved
  throw new Error(
    `No connection, and "${code}" is not in the equipment list saved on this phone. Try again where there is signal.`
  )
}

// ---------------------------------------------------------------------------
// Inspection submission — the single write path for inspectors.
//
// The database function handles all three steps atomically:
//   1. insert the inspection (server-side timestamp, signed-in inspector)
//   2. update equipment.current_status
//   3. if defective, create a pending maintenance_action for GSO
//
// The database also refuses inspections on retired equipment and on equipment
// with an unresolved defect, so those rules hold even if the screen is stale.
// ---------------------------------------------------------------------------

// Without signal the inspection is kept on this phone and sent later
// (offline.js); it then returns { success: true, queued: true }.
// equipmentCode only labels it in the waiting list.
export async function submitInspection(args) {
  validateInspection(args)
  // The same time goes with the first try and, if that fails, with the copy
  // kept on the phone: if the first try did reach the database (the answer
  // was lost on weak signal), the sender finds it and does not send it twice.
  const inspectedAt = new Date().toISOString()
  try {
    await submitInspectionNow({ ...args, inspectedAt })
    return { success: true }
  } catch (err) {
    if (!isNetworkError(err)) throw err
    await queueInspection(
      {
        inspectedAt,
        equipmentId: args.equipmentId,
        conditionStatus: args.conditionStatus,
        findings: args.findings,
        inspectionNotes: args.inspectionNotes,
        actionType: args.actionType,
        priority: args.priority,
        entryMethod: args.entryMethod,
        typedReason: args.typedReason
      },
      `${args.equipmentCode || 'Equipment'} · ${
        args.conditionStatus === 'defective' ? 'Defective' : args.conditionStatus === 'for_disposal' ? 'For disposal' : 'Functional'
      }`
    )
    return { success: true, queued: true }
  }
}

// Sends the inspections waiting on this phone. Returns how many were sent.
export function sendWaitingInspections() {
  return sendQueue(async (args) => {
    if (await alreadyRecorded(args)) return { success: true }
    return submitInspectionNow(args)
  })
}

// True when this exact inspection is already in the database: same unit and
// same inspection time (the database keeps the phone's time, migration 026).
async function alreadyRecorded({ equipmentId, inspectedAt }) {
  if (!equipmentId || !inspectedAt) return false
  await requireSignal()
  const { data, error } = await supabase
    .from('inspections')
    .select('id')
    .eq('equipment_id', equipmentId)
    .eq('inspection_date', inspectedAt)
    .limit(1)
  if (error) {
    if (isNetworkError(error)) throw toError('', error)
    return false
  }
  return (data || []).length > 0
}

function validateInspection({ conditionStatus, findings }) {
  if (!CONDITION_OPTIONS.includes(conditionStatus)) {
    throw new Error('Select a condition first.')
  }
  if (conditionStatus === 'defective' && !(findings || '').trim()) {
    throw new Error('Select what is wrong before submitting.')
  }
  if (conditionStatus === 'for_disposal' && !(findings || '').trim()) {
    throw new Error('Select why it is for disposal before submitting.')
  }
}

// entryMethod 'scanned' | 'typed' (with typedReason), and inspectedAt for an
// inspection sent later from the waiting list (migration 026). Before 026
// the database doesn't take those, so it is sent without them; "For
// disposal" needs 026.
async function submitInspectionNow({
  equipmentId,
  conditionStatus,
  findings,
  inspectionNotes,
  actionType,
  priority,
  entryMethod,
  typedReason,
  inspectedAt
}) {
  if (!CONDITION_OPTIONS.includes(conditionStatus)) {
    throw new Error('Select a condition first.')
  }
  if (conditionStatus === 'defective' && !(findings || '').trim()) {
    throw new Error('Select what is wrong before submitting.')
  }

  let result
  try {
    await requireSignal()
    const base = {
      p_equipment_id: equipmentId,
      p_condition_status: conditionStatus,
      p_findings: (findings || '').trim() || null,
      p_recommended_action: null,
      p_inspection_notes: (inspectionNotes || '').trim() || null,
      p_action_type: actionType || 'other',
      p_priority: priority || 'medium'
    }
    result = await supabase.rpc('submit_inspector_inspection', {
      ...base,
      p_entry_method: entryMethod || null,
      p_typed_reason: entryMethod === 'typed' ? typedReason || null : null,
      p_inspected_at: inspectedAt || null
    })
    if (
      result.error &&
      conditionStatus !== 'for_disposal' &&
      /submit_inspector_inspection|schema cache|could not find the function/i.test(result.error.message || '')
    ) {
      result = await supabase.rpc('submit_inspector_inspection', base)
    }
  } catch (err) {
    throw toError('Submission failed: ', err)
  }

  if (result.error) throw toError('Submission failed: ', result.error)
  return { success: true }
}

// ---------------------------------------------------------------------------
// Dashboards. Both are read through one narrow database function each, scoped
// to the signed-in account.
// ---------------------------------------------------------------------------

export async function getInspectorDashboard() {
  let result
  try {
    await requireSignal()
    result = await supabase.rpc('get_inspector_dashboard')
  } catch (err) {
    throw toError('Could not load dashboard: ', err)
  }
  if (result.error) throw toError('Could not load dashboard: ', result.error)
  return result.data
}

export async function getTechnicianDashboard() {
  let result
  try {
    await requireSignal()
    result = await supabase.rpc('get_technician_dashboard')
  } catch (err) {
    throw toError('Could not load your jobs: ', err)
  }
  if (result.error) throw toError('Could not load your jobs: ', result.error)
  return result.data
}

// The signed-in account's own numbers (migration 009): the same counts the
// web Inspectors / Technicians cards show, plus day-by-day counts for the
// Summary graphs, and whether the account is marked Available.
export async function getMyStats() {
  let result
  try {
    await requireSignal()
    result = await supabase.rpc('get_my_stats')
  } catch (err) {
    throw toError('Could not load your numbers: ', err)
  }
  if (result.error) throw toError('Could not load your numbers: ', result.error)
  return result.data
}

// The inspector's open job orders from the GSO (migrations 010 and 011):
// which building / floor to inspect, by when, how urgent, and each unit with
// whether it has been inspected since the order was given.
export async function getMyInspectionAssignments() {
  let result
  try {
    await requireSignal()
    result = await supabase.rpc('get_my_inspection_assignments')
  } catch (err) {
    throw toError('Could not load your job orders: ', err)
  }
  if (result.error) throw toError('Could not load your job orders: ', result.error)
  return result.data || []
}

// Per equipment type: units in service, functional / needs attention, and
// how many were inspected this month (migration 013) — the same numbers as
// the web Stock page. Null before 013 is run.
export async function getEquipmentOverview() {
  let result
  try {
    await requireSignal()
    result = await supabase.rpc('get_equipment_overview')
  } catch (err) {
    throw toError('Could not load the equipment overview: ', err)
  }
  if (result.error) return null
  return result.data || []
}

// Dates the signed-in inspector / technician will be unavailable (leave,
// training...), migration 012. The admin sees them on the web cards.
// Returns null when the table isn't there yet (before 012 is run).
export async function getMyUnavailableDates() {
  let result
  try {
    await requireSignal()
    result = await supabase
      .from('staff_unavailability')
      .select('id, start_date, end_date, reason')
      .order('start_date', { ascending: true })
  } catch (err) {
    return savedOr(toError('Could not load your dates: ', err))
  }
  if (result.error) {
    if (/does not exist|schema cache/i.test(result.error.message)) return null
    return savedOr(toError('Could not load your dates: ', result.error))
  }
  saveValue('leave-dates', result.data || [])
  return result.data || []
}

// Without signal: my dates as saved on this phone, so the dashboard still
// shows "On leave" offline. Other errors are passed on.
async function savedOr(err) {
  if (err.message === NO_CONNECTION) {
    const saved = await savedValue('leave-dates')
    if (saved) return saved
  }
  throw err
}

export async function addUnavailableDates(profileId, startDate, endDate, reason) {
  let result
  try {
    await requireSignal()
    result = await supabase.from('staff_unavailability').insert([
      {
        profile_id: profileId,
        start_date: startDate,
        end_date: endDate,
        reason: (reason || '').trim() || null
      }
    ])
  } catch (err) {
    throw toError('Could not save your dates: ', err)
  }
  if (result.error) throw toError('Could not save your dates: ', result.error)
}

export async function removeUnavailableDates(id) {
  let result
  try {
    await requireSignal()
    result = await supabase.from('staff_unavailability').delete().eq('id', id)
  } catch (err) {
    throw toError('Could not remove those dates: ', err)
  }
  if (result.error) throw toError('Could not remove those dates: ', result.error)
}

// Why someone is Unavailable, picked when they switch (migration 021).
// "Other" asks for a short note instead.
export const AVAILABILITY_REASONS = ['Sick', 'On leave', 'Off-campus', 'Busy with another task', 'Other']

// Inspectors and technicians set their own Available / Unavailable status,
// with a reason when Unavailable. Before migration 021 the database takes no
// reason, so the switch is saved without it instead of failing.
export async function setMyAvailability(available, reason) {
  const args = { p_available: !!available }
  if (!available && reason) args.p_reason = reason
  let result
  try {
    await requireSignal()
    result = await supabase.rpc('set_my_availability', args)
    if (result.error && args.p_reason && /set_my_availability|schema cache|function/i.test(result.error.message || '')) {
      result = await supabase.rpc('set_my_availability', { p_available: !!available })
    }
  } catch (err) {
    throw toError('Could not change your status: ', err)
  }
  if (result.error) throw toError('Could not change your status: ', result.error)
  return result.data
}

// The reason saved with my current Unavailable status, or null.
export async function getMyAvailabilityReason() {
  try {
    // Without signal: the reason saved on this phone the last time.
    if (!(await hasSignal())) return savedValue('availability-reason')
    const { data: auth } = await supabase.auth.getUser()
    const id = auth?.user?.id
    if (!id) return null
    const { data, error } = await supabase.from('profiles').select('availability_reason').eq('id', id).maybeSingle()
    if (error) return null
    const reason = data?.availability_reason || null
    saveValue('availability-reason', reason)
    return reason
  } catch {
    return savedValue('availability-reason')
  }
}

// Technician updates the repair status of an assigned job.
// status: 'working' | 'repaired'. GSO verifies and records the final outcome.
// Without signal the update is kept on this phone and sent later
// (offline.js); it then returns { success: true, queued: true }.
// equipmentCode only labels it in the waiting list.
export async function updateRepairStatus(actionId, status, note, equipmentCode = null) {
  try {
    return await updateRepairStatusNow({ actionId, status, note })
  } catch (err) {
    if (!isNetworkError(err)) throw err
    await queueRepairUpdate(
      { actionId, status, note },
      `${equipmentCode || 'Job'} · ${status === 'repaired' ? 'Repaired' : 'Working on it'}`
    )
    return { success: true, queued: true }
  }
}

// Sends the repair updates waiting on this phone. Returns how many were sent.
export function sendWaitingRepairUpdates() {
  return sendRepairQueue(async (args) => {
    try {
      return await updateRepairStatusNow(args)
    } catch (err) {
      // Refused because the job already moved on, maybe by this very update
      // on an earlier try whose answer was lost: then it is done, not refused.
      if (!isNetworkError(err) && (await alreadyApplied(args))) return { success: true }
      throw err
    }
  })
}

// True when the job already has this status, or is already repaired.
async function alreadyApplied({ actionId, status }) {
  try {
    const { data, error } = await supabase
      .from('maintenance_actions')
      .select('repair_status')
      .eq('id', actionId)
      .maybeSingle()
    if (error || !data) return false
    return data.repair_status === status || data.repair_status === 'repaired'
  } catch {
    return false
  }
}

async function updateRepairStatusNow({ actionId, status, note }) {
  let result
  try {
    await requireSignal()
    result = await supabase.rpc('update_repair_status', {
      p_action_id: actionId,
      p_repair_status: status,
      p_note: (note || '').trim() || null
    })
  } catch (err) {
    throw toError('Update failed: ', err)
  }
  if (result.error) throw toError('Update failed: ', result.error)
  return { success: true }
}

// "3 days ago", "just now" — for dashboard lists.
export function relativeTime(dateString) {
  if (!dateString) return 'Never inspected'
  const mins = Math.floor((new Date() - new Date(dateString)) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} month${months === 1 ? '' : 's'} ago`
  const years = Math.floor(months / 12)
  return `${years} year${years === 1 ? '' : 's'} ago`
}

// "Nov 4, 2026, 3:45 PM" — full date and time, for places where the exact
// moment matters more than "3 days ago".
export function formatDateTime(dateString) {
  if (!dateString) return ''
  return new Date(dateString).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
}

// Days until expiry — negative means already expired.
//
// A bare 'YYYY-MM-DD' string is parsed by JavaScript as UTC midnight, which
// in timezones behind UTC lands on the previous local day and makes every
// expiry read one day early. Building the date from its parts keeps it on
// the calendar day it was entered as, in any timezone.
export function daysUntil(dateString) {
  if (!dateString) return null

  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateString)
  const target = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date(dateString)
  target.setHours(0, 0, 0, 0)

  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return Math.round((target - today) / 86400000)
}
