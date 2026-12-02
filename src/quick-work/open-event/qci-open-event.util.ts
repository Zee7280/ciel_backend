/**
 * QCI open event (CIEL_PK_QCI_Open_Event_v4): an event a student lead describes once; faculty endorse
 * it, then students register, check in and add proof themselves. Phase 1: create → endorse →
 * register. Phase 2: live check-in and check-out (rotating code, GPS, one phone per account),
 * marshals, manual check-in, walk-ins and ending the event. Pure rules only, shared by the service
 * and its tests.
 */
import { createHash, createHmac } from 'crypto';

export type QciOpenEventStage =
  | 'draft'
  | 'endorse'
  | 'open'
  | 'live'
  | 'proof'
  | 'faculty'
  | 'host'
  | 'ciel'
  | 'approved'
  /** Faculty declined to endorse it. Final: registration never opens and it cannot be sent again. */
  | 'rejected';

export const QCI_OPEN_EVENT_STAGES: readonly QciOpenEventStage[] = [
  'draft',
  'endorse',
  'open',
  'live',
  'proof',
  'faculty',
  'host',
  'ciel',
  'approved',
  'rejected',
];

export const QCI_OPEN_EVENT_MAX = {
  participants: 500,
  sdgs: 5,
  title: 160,
  location: 200,
} as const;

export const QCI_OPEN_EVENT_ACTIVITY_TYPES = [
  'Tree plantation drive',
  'Awareness campaign',
  'Pinktober event',
  'Community clean-up',
  'Donation drive',
  'Community outreach',
  'Other service activity',
] as const;
export const QCI_OPEN_EVENT_OTHER = 'Other service activity';

export const QCI_OPEN_EVENT_RADII = [100, 150, 300, 500] as const;
export const QCI_OPEN_EVENT_IN_BEFORE = [15, 30, 60] as const;
/** Minutes after the start, or "end" (check-in stays open until the event ends). */
export const QCI_OPEN_EVENT_IN_CLOSE = ['15', '30', '60', 'end'] as const;
/** "any" (any time after check-in) or minutes before the end. */
export const QCI_OPEN_EVENT_OUT_OPEN = ['any', '30', '15'] as const;
export const QCI_OPEN_EVENT_OUT_AFTER = [15, 30, 60] as const;
export const QCI_OPEN_EVENT_AUDIENCES = ['university', 'any'] as const;
export type QciOpenEventAudience = (typeof QCI_OPEN_EVENT_AUDIENCES)[number];

export const QCI_OPEN_EVENT_AUDIENCE_LABEL: Record<
  QciOpenEventAudience,
  string
> = {
  university: 'Students of my university only',
  any: 'Any CIEL student with the link',
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PIN_RE = /^\s*-?\d{1,2}(\.\d+)?\s*,\s*-?\d{1,3}(\.\d+)?\s*$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The event fields a lead edits (all strings/numbers as stored). */
export interface QciOpenEventFields {
  title: string;
  activityType: string;
  activityTypeOther: string;
  eventDate: string;
  startTime: string;
  endTime: string;
  online: boolean;
  location: string;
  locationPin: string;
  radiusMeters: number;
  host: string;
  hostEmail: string;
  sdgs: number[];
  capacity: number;
  audience: QciOpenEventAudience;
  breakMinutes: number;
  checkInOpensBefore: number;
  checkInCloses: string;
  checkOutOpens: string;
  checkOutClosesAfter: number;
  leadStudentId: string;
  university: string;
  department: string;
  facultyName: string;
  facultyEmail: string;
}

export function minutesOf(time: string): number {
  const m = TIME_RE.exec(String(time ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : Number.NaN;
}

export function normalizeEmail(value: string): string {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

/** Today in Pakistan (UTC+5), as YYYY-MM-DD. */
export function pktToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 5 * 3600 * 1000).toISOString().slice(0, 10);
}

/** The PKT instant (as epoch ms) of a date and an HH:MM time. */
export function pktInstant(date: string, time: string): number {
  const mins = minutesOf(time);
  if (!DATE_RE.test(date) || !Number.isFinite(mins)) return Number.NaN;
  return Date.parse(`${date}T00:00:00Z`) + (mins - 5 * 60) * 60 * 1000;
}

/**
 * Everything that stops a lead from sending the event to faculty, in the design's wording. Pure:
 * `today` is the PKT date and `leadEmail` the lead's own account email.
 */
export function openEventErrors(
  v: QciOpenEventFields,
  today: string,
  leadEmail: string,
): string[] {
  const e: string[] = [];
  if (
    !v.title.trim() ||
    !v.activityType ||
    !v.location.trim() ||
    !v.eventDate
  ) {
    e.push('Enter the event title, type, date and venue.');
  }
  if (
    v.activityType &&
    !(QCI_OPEN_EVENT_ACTIVITY_TYPES as readonly string[]).includes(
      v.activityType,
    )
  ) {
    e.push('Choose an activity type from the list.');
  }
  if (v.eventDate && !DATE_RE.test(v.eventDate)) {
    e.push('Enter the event date.');
  } else if (v.eventDate && v.eventDate < today) {
    e.push(
      'Open events are created before they happen. For work already completed, use the Quick Impact Log.',
    );
  }
  if (v.activityType === QCI_OPEN_EVENT_OTHER && !v.activityTypeOther.trim()) {
    e.push('Describe the activity type for “Other”.');
  }
  const s = minutesOf(v.startTime);
  const en = minutesOf(v.endTime);
  if (!Number.isFinite(s) || !Number.isFinite(en) || en <= s) {
    e.push('Choose an end time after the start time on the same day.');
  }
  if (!v.online && !PIN_RE.test(v.locationPin.trim())) {
    e.push(
      'Pin the venue on the map. Check-in uses the pin to confirm students are on site.',
    );
  }
  if (
    !v.online &&
    !(QCI_OPEN_EVENT_RADII as readonly number[]).includes(v.radiusMeters)
  ) {
    e.push('Choose a check-in radius.');
  }
  if (v.sdgs.length > QCI_OPEN_EVENT_MAX.sdgs) {
    e.push(`Choose up to ${QCI_OPEN_EVENT_MAX.sdgs} SDGs.`);
  }
  if (v.sdgs.some((g) => !Number.isInteger(g) || g < 1 || g > 17)) {
    e.push('Choose SDGs from 1 to 17.');
  }
  if (v.hostEmail.trim() && !EMAIL_RE.test(v.hostEmail.trim())) {
    e.push('Enter a valid host email, or leave it empty.');
  }
  const cap = v.capacity;
  if (
    !Number.isInteger(cap) ||
    cap < 2 ||
    cap > QCI_OPEN_EVENT_MAX.participants
  ) {
    e.push(
      `Capacity must be a whole number between 2 and ${QCI_OPEN_EVENT_MAX.participants}.`,
    );
  }
  const br = v.breakMinutes;
  if (
    !Number.isInteger(br) ||
    br < 0 ||
    (Number.isFinite(en - s) && br >= en - s)
  ) {
    e.push('Break minutes must be a whole number shorter than the event.');
  }
  if (
    !(QCI_OPEN_EVENT_IN_BEFORE as readonly number[]).includes(
      v.checkInOpensBefore,
    ) ||
    !(QCI_OPEN_EVENT_IN_CLOSE as readonly string[]).includes(v.checkInCloses) ||
    !(QCI_OPEN_EVENT_OUT_OPEN as readonly string[]).includes(v.checkOutOpens) ||
    !(QCI_OPEN_EVENT_OUT_AFTER as readonly number[]).includes(
      v.checkOutClosesAfter,
    )
  ) {
    e.push('Choose the check-in and check-out windows.');
  }
  if (!v.leadStudentId.trim()) e.push('Enter your student ID.');
  if (!v.university.trim() || !v.department.trim()) {
    e.push('Enter your university and department / programme.');
  }
  if (!v.facultyName.trim() || !EMAIL_RE.test(v.facultyEmail.trim())) {
    e.push('Enter a coordinating faculty name and valid email.');
  }
  if (
    v.facultyEmail.trim() &&
    normalizeEmail(v.facultyEmail) === normalizeEmail(leadEmail)
  ) {
    e.push('The coordinating faculty email cannot be a participant’s email.');
  }
  // The lead cannot confirm their own event as its host. The coordinating faculty may also be
  // the host contact (e.g. a university society), so the faculty's email is allowed here.
  if (
    v.hostEmail.trim() &&
    String(leadEmail ?? '').trim() &&
    normalizeEmail(leadEmail) === normalizeEmail(v.hostEmail)
  ) {
    e.push('The host email must be the host organisation’s, not yours.');
  }
  return e;
}

/** Check-in / check-out windows in minutes of the day (end time is when hours stop). */
export function attendanceWindows(v: QciOpenEventFields) {
  const s = minutesOf(v.startTime);
  const en = minutesOf(v.endTime);
  if (!Number.isFinite(s) || !Number.isFinite(en) || en <= s) return null;
  const inOpen = s - v.checkInOpensBefore;
  const inClose = v.checkInCloses === 'end' ? en : s + Number(v.checkInCloses);
  const outOpen =
    v.checkOutOpens === 'any' ? null : en - Number(v.checkOutOpens);
  const outClose = en + v.checkOutClosesAfter;
  return { inOpen, inClose: Math.min(inClose, en), outOpen, outClose };
}

const JOIN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Short, unambiguous join code (no 0/O, 1/I). */
export function newJoinCode(random: () => number = Math.random): string {
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += JOIN_ALPHABET[Math.floor(random() * JOIN_ALPHABET.length)];
  }
  return out;
}

export function sameUniversity(a: string, b: string): boolean {
  const n = (x: string) =>
    String(x ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  return Boolean(n(a)) && n(a) === n(b);
}

/** Why a student cannot register right now, or null. Pure; `now` in epoch ms. */
export function registrationBlock(input: {
  stage: QciOpenEventStage;
  eventDate: string;
  endTime: string;
  capacity: number;
  registered: number;
  audience: QciOpenEventAudience;
  eventUniversity: string;
  studentUniversity: string;
  now: number;
}): string | null {
  if (input.stage === 'draft' || input.stage === 'endorse') {
    return 'Registration opens once faculty endorses the event.';
  }
  if (input.stage === 'rejected') {
    return 'Faculty did not endorse this event, so registration will not open.';
  }
  if (input.stage !== 'open') return 'Registration for this event has closed.';
  const end = pktInstant(input.eventDate, input.endTime);
  if (Number.isFinite(end) && input.now > end) {
    return 'This event has already ended.';
  }
  if (input.registered >= input.capacity) return 'This event is full.';
  if (
    input.audience === 'university' &&
    !sameUniversity(input.eventUniversity, input.studentUniversity)
  ) {
    return `This event is open to students of ${input.eventUniversity} only.`;
  }
  return null;
}

/* ---------------- phase 2: live check-in ---------------- */

/** The live code changes every 30 seconds; the previous code is still accepted for one period. */
export const QCI_LIVE_CODE_PERIOD_MS = 30_000;
/** No student is credited more than nine hours for one event day. */
export const QCI_DAILY_MAX_MINUTES = 9 * 60;

export type QciScanKind = 'in' | 'out';

/** Six digits from an HMAC of the event's secret and the 30-second period. */
export function liveCodeFor(secret: string, period: number): string {
  const digest = createHmac('sha256', String(secret))
    .update(`qci-live:${period}`)
    .digest();
  return String(100000 + (digest.readUInt32BE(0) % 900000));
}

export function liveCodeNow(secret: string, now: number) {
  const period = Math.floor(now / QCI_LIVE_CODE_PERIOD_MS);
  const secondsLeft = Math.max(
    1,
    Math.ceil(((period + 1) * QCI_LIVE_CODE_PERIOD_MS - now) / 1000),
  );
  return { code: liveCodeFor(secret, period), secondsLeft };
}

/** True for the current code or the one just before it (a scan in flight across the change). */
export function liveCodeMatches(
  secret: string,
  code: string,
  now: number,
): boolean {
  const clean = String(code ?? '').replace(/\s+/g, '');
  if (!secret || !/^\d{6}$/.test(clean)) return false;
  const period = Math.floor(now / QCI_LIVE_CODE_PERIOD_MS);
  return (
    clean === liveCodeFor(secret, period) ||
    clean === liveCodeFor(secret, period - 1)
  );
}

/** Great-circle distance in metres from a "lat,lng" pin, or null when the pin or point is invalid. */
export function distanceMeters(
  pin: string,
  lat: number,
  lng: number,
): number | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(
    String(pin ?? ''),
  );
  if (!m || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const [la1, lo1] = [Number(m[1]), Number(m[2])];
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat - la1);
  const dLng = rad(lng - lo1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(la1)) * Math.cos(rad(lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/** Minutes of the day in Pakistan time for an instant, on the given PKT date (or NaN). */
export function pktMinutesOn(date: string, at: number): number {
  const day = Date.parse(`${date}T00:00:00Z`);
  if (!DATE_RE.test(date) || !Number.isFinite(day) || !Number.isFinite(at)) {
    return Number.NaN;
  }
  return Math.floor((at - (day - 5 * 3600 * 1000)) / 60000);
}

/** "9:30 AM" for minutes of the day (may run past midnight for late check-out windows). */
export function clock12(mins: number): string {
  if (!Number.isFinite(mins)) return '';
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  return `${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'AM' : 'PM'}`;
}

/** When the lead may start check-in: the moment check-in opens on the event day (epoch ms). */
export function checkInUnlockAt(v: QciOpenEventFields): number {
  const w = attendanceWindows(v);
  const day = Date.parse(`${v.eventDate}T00:00:00Z`);
  if (!w || !DATE_RE.test(v.eventDate) || !Number.isFinite(day)) {
    return Number.NaN;
  }
  return day + (w.inOpen - 5 * 60) * 60000;
}

/** Whether a scan of this kind is accepted now; the message is the design's wording for a refusal. */
export function scanWindowError(
  v: QciOpenEventFields,
  kind: QciScanKind,
  now: number,
): string | null {
  const w = attendanceWindows(v);
  const m = pktMinutesOn(v.eventDate, now);
  if (!w || !Number.isFinite(m)) return 'This event has no valid time window.';
  if (kind === 'in') {
    if (m < w.inOpen) return `Check-in opens at ${clock12(w.inOpen)}.`;
    if (m > w.inClose) return `Check-in closed at ${clock12(w.inClose)}.`;
    return null;
  }
  if (w.outOpen !== null && m < w.outOpen) {
    return `Check-out opens at ${clock12(w.outOpen)}.`;
  }
  if (m > w.outClose) return `Check-out closed at ${clock12(w.outClose)}.`;
  return null;
}

/**
 * Minutes credited for one student: from check-in (or the start) to check-out (or the end),
 * whichever is inside the event, less the break, capped at nine hours. No check-out, no minutes.
 */
export function creditedMinutes(
  v: QciOpenEventFields,
  checkInAt: number | null,
  checkOutAt: number | null,
): number {
  if (checkInAt == null || checkOutAt == null) return 0;
  const s = minutesOf(v.startTime);
  const en = minutesOf(v.endTime);
  const i = pktMinutesOn(v.eventDate, checkInAt);
  const o = pktMinutesOn(v.eventDate, checkOutAt);
  if (![s, en, i, o].every(Number.isFinite) || o <= i) return 0;
  const br = Math.max(0, Number(v.breakMinutes) || 0);
  return Math.max(
    0,
    Math.min(QCI_DAILY_MAX_MINUTES, Math.min(o, en) - Math.max(i, s) - br),
  );
}

/** One-way hash of the phone's install id: enough to spot one phone used by two accounts. */
export function deviceHash(deviceId: string): string {
  const id = String(deviceId ?? '').trim();
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(id)) return '';
  return createHash('sha256')
    .update(`qci-device:${id}`)
    .digest('hex')
    .slice(0, 40);
}

/** The flags the lead reviews (design wording). */
export const QCI_FLAG = {
  manual: 'Manual check-in by marshal',
  noOut: 'No check-out scan',
  gps: 'GPS outside venue radius',
  device: 'Phone used by another account',
  walk: 'Walk-in registration',
  dup: 'Same photo as another student',
} as const;

export function attendanceFlags(
  r: {
    checkInAt: Date | null;
    checkOutAt: Date | null;
    checkInMode: string;
    checkInGpsOk: boolean | null;
    sharedDevice: boolean;
    walkIn: boolean;
    /** Phase 3: this student's proof photo is the same file as another student's. */
    dupPhoto?: boolean;
  },
  opts: { online: boolean; ended: boolean },
): string[] {
  const f: string[] = [];
  if (!r.checkInAt) return f;
  if (r.checkInMode === 'manual') f.push(QCI_FLAG.manual);
  if (opts.ended && !r.checkOutAt) f.push(QCI_FLAG.noOut);
  if (!opts.online && r.checkInMode === 'qr' && r.checkInGpsOk !== true) {
    f.push(QCI_FLAG.gps);
  }
  if (r.sharedDevice) f.push(QCI_FLAG.device);
  if (r.walkIn) f.push(QCI_FLAG.walk);
  if (r.dupPhoto) f.push(QCI_FLAG.dup);
  return f;
}

/* ---------------- phase 3: proof, review, final approval ---------------- */

export const QCI_CLOSE_MAX = {
  summary: 1000,
  caption: 160,
  evidence: 10,
  people: 10_000_000,
  note: 400,
} as const;

export const QCI_VISIBILITY = [
  'Faculty, University & CIEL PK only',
  'Public with consent',
] as const;

/** Host confirmation: the one-time code expires after a week and locks after five wrong tries. */
export const QCI_HOST_CODE_TTL_MS = 7 * 24 * 3600 * 1000;
export const QCI_HOST_MAX_ATTEMPTS = 5;

export type QciPersonStatus =
  | 'reg'
  | 'onsite'
  | 'left'
  | 'noshow'
  | 'rejected'
  | 'noproof'
  | 'verified'
  | 'flagged'
  | 'cleared';

/** The design's status for one student (`ended` once the event left the live stage). */
export function personStatus(
  r: {
    checkInAt: Date | null;
    checkOutAt: Date | null;
    isLead: boolean;
    hasProof: boolean;
    flags: string[];
    leadDecision: string;
    facultyRejected: boolean;
  },
  ended: boolean,
): QciPersonStatus {
  if (!ended) return !r.checkInAt ? 'reg' : r.checkOutAt ? 'left' : 'onsite';
  if (!r.checkInAt) return 'noshow';
  if (r.leadDecision === 'rejected' || r.facultyRejected) return 'rejected';
  if (!r.hasProof) return 'noproof';
  if (!r.flags.length) return 'verified';
  return r.leadDecision === 'approved' ? 'cleared' : 'flagged';
}

/** Faculty reviews a random sample: 10% of the auto-verified students, at least ten. */
export function reviewSampleSize(autoVerified: number): number {
  return Math.min(autoVerified, Math.max(10, Math.ceil(autoVerified * 0.1)));
}

/** Everything that stops the lead submitting the record to faculty (design wording). */
export function closeRecordErrors(c: {
  summary: string;
  evidenceCount: number;
  evidenceWithoutCaption: number;
  peopleReached: number | null;
  peopleTarget: number | null;
  flaggedWaiting: number;
  consent: boolean;
  honest: boolean;
}): string[] {
  const e: string[] = [];
  if (!c.summary.trim()) e.push('Describe what the group did.');
  if (!c.evidenceCount) e.push('Attach at least one event photo or document.');
  if (c.evidenceWithoutCaption) {
    e.push('Add a short caption to each evidence file.');
  }
  if (
    c.peopleReached != null &&
    (!Number.isInteger(c.peopleReached) || c.peopleReached < 0)
  ) {
    e.push('People reached must be a non-negative whole number.');
  } else if (
    c.peopleReached != null &&
    c.peopleReached > QCI_CLOSE_MAX.people
  ) {
    e.push('People reached cannot be more than 10,000,000.');
  }
  if (
    c.peopleTarget != null &&
    (!Number.isInteger(c.peopleTarget) || c.peopleTarget < 1)
  ) {
    e.push(
      'People target must be a whole number of 1 or more, or leave it empty.',
    );
  } else if (c.peopleTarget != null && c.peopleTarget > QCI_CLOSE_MAX.people) {
    e.push('People target cannot be more than 10,000,000.');
  }
  if (c.flaggedWaiting) {
    e.push(
      `Clear or reject every flagged student: ${c.flaggedWaiting} still waiting.`,
    );
  }
  if (!c.consent || !c.honest) {
    e.push('Confirm evidence consent and the attendance declaration.');
  }
  return e;
}

/** HH:MM in Pakistan time for an instant. */
export function pktClock(at: number): string {
  const d = new Date(at + 5 * 3600 * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/**
 * The credited window for the Quick Impact Log: arrival and departure inside the event, shortened
 * at the end so departure − arrival − break equals the credited minutes (nine-hour cap included).
 */
export function creditedWindow(
  v: QciOpenEventFields,
  checkInAt: number,
  checkOutAt: number,
): { startTime: string; endTime: string; minutes: number } | null {
  const minutes = creditedMinutes(v, checkInAt, checkOutAt);
  if (minutes <= 0) return null;
  const s = minutesOf(v.startTime);
  const i = pktMinutesOn(v.eventDate, checkInAt);
  const start = Math.max(i, s);
  const end = start + minutes + Math.max(0, Number(v.breakMinutes) || 0);
  const hhmm = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  if (end > 24 * 60) return null;
  return { startTime: hhmm(start), endTime: hhmm(end), minutes };
}

/** Hash of the host's one-time code, salted with the link token (the code itself is never stored). */
export function hostCodeHash(token: string, code: string): string {
  return createHash('sha256')
    .update(`qci-host:${token}:${String(code ?? '').replace(/\s+/g, '')}`)
    .digest('hex');
}

/** One line of the record trail shown in every stakeholder's summary (design: "Record trail (N)"). */
export type QciTrailLine = { who: string; what: string; at: string };

/**
 * The record trail, newest first, in the design's words. Built only from stage moves: who acted and
 * when. Notes (send-back reasons) stay out of it; they are shown only to the people they are for.
 */
export function qciTrail(
  history: Array<{ action: string; at: string; note?: string }>,
  names: {
    lead: string;
    faculty: string;
    host: string;
    credited?: { students: number; minutes: number } | null;
  },
): QciTrailLine[] {
  const lead = names.lead || 'Team lead';
  const faculty = names.faculty || 'Faculty';
  const hours = (m: number) =>
    String(Math.round((m / 60) * 100) / 100).replace(/\.0+$/, '');
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const line = (a: {
    action: string;
    note?: string;
  }): [string, string] | null => {
    switch (a.action) {
      case 'created':
        return [lead, 'created the event'];
      case 'sent':
        return [lead, 'asked faculty to endorse the event'];
      case 'withdrawn':
        return [lead, 'withdrew the endorsement request to edit the event'];
      case 'returned':
        return [faculty, 'sent the event back to the lead'];
      case 'endorsed':
        return [faculty, 'endorsed the event; registration opened'];
      case 'rejected':
        return [faculty, 'did not endorse the event'];
      case 'checkin-started':
        return [lead, 'opened check-in'];
      case 'checkout-extended':
        return [lead, `extended check-out to ${a.note || 'later'}`];
      case 'ended':
        return [lead, 'ended the event; proof window opened'];
      case 'record-submitted':
        return [lead, 'submitted the event record to faculty'];
      case 'record-returned':
        return [faculty, 'sent the record back to the lead'];
      case 'faculty-approved':
        return [faculty, 'approved the event record'];
      case 'host-confirmed':
        return [
          names.host || 'Host',
          'confirmed the event with a one-time code',
        ];
      case 'ciel-returned':
        return ['CIEL PK', 'returned the record to faculty'];
      case 'ciel-approved':
        return [
          'CIEL PK',
          names.credited
            ? `gave final approval; ${hours(names.credited.minutes)} person-hours credited to ${plural(names.credited.students, 'student')}`
            : 'gave final approval',
        ];
      default:
        return null;
    }
  };
  const out: QciTrailLine[] = [];
  for (const h of history ?? []) {
    const l = line(h);
    if (l) out.push({ who: l[0], what: l[1], at: h.at });
  }
  return out.reverse();
}

/** Before registration opens (no join code, no roster): draft, waiting for faculty, or rejected. */
export function qciPreOpen(stage: QciOpenEventStage): boolean {
  return stage === 'draft' || stage === 'endorse' || stage === 'rejected';
}

/** After the event (record, proof and review): every stage from the proof window on. */
export function qciEndedStage(stage: QciOpenEventStage): boolean {
  return !['draft', 'endorse', 'open', 'live', 'rejected'].includes(stage);
}
