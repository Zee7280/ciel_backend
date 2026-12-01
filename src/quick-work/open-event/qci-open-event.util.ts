/**
 * QCI open event (CIEL_PK_QCI_Open_Event_v4): an event a student lead describes once; faculty endorse
 * it, then students register, check in and add proof themselves. Phase 1 covers create → endorse →
 * register. Pure rules only, shared by the service and its tests.
 */

export type QciOpenEventStage =
  | 'draft'
  | 'endorse'
  | 'open'
  | 'live'
  | 'proof'
  | 'faculty'
  | 'host'
  | 'ciel'
  | 'approved';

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
