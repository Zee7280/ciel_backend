/**
 * CIEL PK Super Admin review record for the CII analyser (revised analyser: "Source packet" and
 * "Review decision"). It holds which evidence originals the reviewer inspected, any material
 * integrity or harm concern with its resolution, the package answers to the 40-question evidence
 * map ("40-question bank"), and a short event history.
 *
 * Advisory only: nothing here changes a mark, the CII or the badge, and the approval path does not
 * read it. Stored in its own `select: false` column so it never leaves the Admin endpoints.
 */

export type CiiReviewConcernStatus = 'none' | 'open' | 'resolved';

export interface CiiReviewInspection {
  name: string;
  by: string;
  at: string;
}

export interface CiiReviewConcern {
  status: CiiReviewConcernStatus;
  note: string;
  by: string;
  at: string;
}

export interface CiiReviewEvent {
  event: string;
  detail: string;
  by: string;
  at: string;
}

export const CII_QUESTION_ANSWER_STATUSES = [
  'Fully supported',
  'Partially supported',
  'Unsupported',
  'Not applicable',
] as const;
export type CiiQuestionAnswerStatus =
  (typeof CII_QUESTION_ANSWER_STATUSES)[number];

/**
 * The 40 original question IDs of the revised analyser's evidence map (selected from the
 * 440-question university bank). The frontend bank (utils/ciiQuestionBank.ts) carries the text.
 */
export const CII_BANK_QUESTION_IDS: readonly string[] = [
  'M04-Q01',
  'M04-Q04',
  'M25-Q07',
  'M03-Q01',
  'M03-Q02',
  'M03-Q03',
  'M03-Q06',
  'M03-Q13',
  'M03-Q08',
  'M26-Q07',
  'M25-Q03',
  'M05-Q01',
  'M05-Q02',
  'M25-Q04',
  'M06-Q01',
  'M06-Q02',
  'M06-Q06',
  'M06-Q10',
  'M06-Q12',
  'M23-Q07',
  'M03-Q11',
  'M21-Q03',
  'M21-Q06',
  'M07-Q11',
  'M07-Q01',
  'M07-Q04',
  'M07-Q10',
  'M26-Q01',
  'M26-Q02',
  'M26-Q04',
  'M26-Q09',
  'M26-Q17',
  'M08-Q09',
  'M25-Q11',
  'M03-Q14',
  'M25-Q09',
  'M21-Q07',
  'M25-Q13',
  'M06-Q03',
  'M25-Q10',
];

/**
 * Package sources an answer may cite: the opportunity and roster, attendance, flashcard,
 * sign-off, report sections S1–S9, evidence originals (E01 …) and Admin additions (ADD-1 …).
 */
const CII_ANSWER_REF = /^(OPP|ATTEND|FLASH|SIGN|S[1-9]|E\d{1,3}|ADD-\d{1,3})$/;
export const CII_ANSWER_REF_LIMIT = 40;
export const CII_ANSWER_REASON_MAX = 2000;

export interface CiiQuestionAnswer {
  status: CiiQuestionAnswerStatus;
  reason: string;
  refs: string[];
  by: string;
  at: string;
}

export interface CiiReviewRecord {
  /** Bumped on every saved change; the editor sends the revision it read. */
  revision: number;
  inspected: Record<string, CiiReviewInspection>;
  concern: CiiReviewConcern | null;
  /** 40-question bank package answers, by question ID. Coverage adds no marks. */
  answers: Record<string, CiiQuestionAnswer>;
  events: CiiReviewEvent[];
}

export type CiiReviewAction =
  | { action: 'inspect' | 'uninspect'; fileKey: string; fileName?: string }
  | {
      action: 'concern';
      concernStatus: CiiReviewConcernStatus;
      concernNote?: string;
    }
  | {
      action: 'answer';
      questionId: string;
      answerStatus: string;
      answerReason?: string;
      answerRefs?: unknown;
    };

/** Oldest events are dropped past this many, so the column stays small. */
export const CII_REVIEW_EVENT_LIMIT = 200;
/** A file key is the original's stored URL (query string removed) or its name. */
export const CII_REVIEW_FILE_KEY_MAX = 1000;

export class CiiReviewRecordError extends Error {}

const str = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : typeof value === 'number'
      ? String(value)
      : '';

export function emptyCiiReviewRecord(): CiiReviewRecord {
  return { revision: 0, inspected: {}, concern: null, answers: {}, events: [] };
}

/** A stored value read defensively: anything malformed becomes an empty record. */
export function readCiiReviewRecord(value: unknown): CiiReviewRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return emptyCiiReviewRecord();
  }
  const raw = value as Record<string, unknown>;
  const inspected: Record<string, CiiReviewInspection> = {};
  const rawInspected = raw.inspected;
  if (
    rawInspected &&
    typeof rawInspected === 'object' &&
    !Array.isArray(rawInspected)
  ) {
    for (const [key, item] of Object.entries(
      rawInspected as Record<string, unknown>,
    )) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      inspected[key] = {
        name: str(row.name),
        by: str(row.by),
        at: str(row.at),
      };
    }
  }
  const rawConcern = raw.concern as Record<string, unknown> | null | undefined;
  const status = rawConcern?.status;
  const concern: CiiReviewConcern | null =
    rawConcern &&
    (status === 'none' || status === 'open' || status === 'resolved')
      ? {
          status,
          note: str(rawConcern.note),
          by: str(rawConcern.by),
          at: str(rawConcern.at),
        }
      : null;
  const answers: Record<string, CiiQuestionAnswer> = {};
  const rawAnswers = raw.answers;
  if (
    rawAnswers &&
    typeof rawAnswers === 'object' &&
    !Array.isArray(rawAnswers)
  ) {
    for (const [key, item] of Object.entries(
      rawAnswers as Record<string, unknown>,
    )) {
      if (!CII_BANK_QUESTION_IDS.includes(key)) continue;
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const status = CII_QUESTION_ANSWER_STATUSES.find((x) => x === row.status);
      if (!status) continue;
      answers[key] = {
        status,
        reason: str(row.reason),
        refs: Array.isArray(row.refs)
          ? (row.refs as unknown[])
              .map(str)
              .filter((r) => CII_ANSWER_REF.test(r))
          : [],
        by: str(row.by),
        at: str(row.at),
      };
    }
  }
  const events = Array.isArray(raw.events)
    ? (raw.events as unknown[])
        .filter(
          (e): e is Record<string, unknown> => !!e && typeof e === 'object',
        )
        .map((e) => ({
          event: str(e.event),
          detail: str(e.detail),
          by: str(e.by),
          at: str(e.at),
        }))
    : [];
  const revision = Number(raw.revision);
  return {
    revision: Number.isInteger(revision) && revision >= 0 ? revision : 0,
    inspected,
    concern,
    answers,
    events,
  };
}

/** Same key for the same original, whatever signed query string the URL carries today. */
export function ciiReviewFileKey(value: string): string {
  const text = String(value ?? '').trim();
  const cut = text.split(/[?#]/)[0] ?? '';
  return cut.slice(0, CII_REVIEW_FILE_KEY_MAX);
}

/** Applies one reviewer action. Returns the next record, or null when nothing changes. */
export function applyCiiReviewAction(
  current: CiiReviewRecord,
  input: CiiReviewAction,
  actorId: string,
  at: string,
): CiiReviewRecord | null {
  const events = [...current.events];
  const push = (event: string, detail: string) => {
    events.push({ event, detail, by: actorId, at });
    while (events.length > CII_REVIEW_EVENT_LIMIT) events.shift();
  };
  if (input.action === 'answer') {
    const id = String(input.questionId ?? '').trim();
    if (!CII_BANK_QUESTION_IDS.includes(id)) {
      throw new CiiReviewRecordError(
        'Choose a question from the 40-question bank.',
      );
    }
    const status = CII_QUESTION_ANSWER_STATUSES.find(
      (x) => x === input.answerStatus,
    );
    const reason = String(input.answerReason ?? '')
      .trim()
      .slice(0, CII_ANSWER_REASON_MAX);
    if (!status || !reason) {
      throw new CiiReviewRecordError(
        'Choose a support status and record the answer or reason.',
      );
    }
    const rawRefs = Array.isArray(input.answerRefs) ? input.answerRefs : [];
    const refs: string[] = [];
    for (const ref of rawRefs) {
      const value = str(ref).trim();
      if (!CII_ANSWER_REF.test(value)) {
        throw new CiiReviewRecordError(
          `Unknown package source: ${value.slice(0, 20)}.`,
        );
      }
      if (!refs.includes(value)) refs.push(value);
    }
    if (refs.length > CII_ANSWER_REF_LIMIT) {
      throw new CiiReviewRecordError('Cite fewer package sources.');
    }
    if (
      (status === 'Fully supported' || status === 'Partially supported') &&
      !refs.length
    ) {
      throw new CiiReviewRecordError('Cite a source for the supported answer.');
    }
    const before = current.answers[id];
    if (
      before &&
      before.status === status &&
      before.reason === reason &&
      before.refs.join('|') === refs.join('|')
    ) {
      return null;
    }
    push('Package answer saved', `${id} · ${status}`);
    return {
      revision: current.revision + 1,
      inspected: current.inspected,
      concern: current.concern,
      answers: {
        ...current.answers,
        [id]: { status, reason, refs, by: actorId, at },
      },
      events,
    };
  }
  if (input.action === 'concern') {
    const status = input.concernStatus;
    if (status !== 'none' && status !== 'open' && status !== 'resolved') {
      throw new CiiReviewRecordError('Choose the concern status.');
    }
    const note = String(input.concernNote ?? '')
      .trim()
      .slice(0, 2000);
    if ((status === 'open' || status === 'resolved') && note.length < 8) {
      throw new CiiReviewRecordError(
        status === 'open'
          ? 'Describe the concern in at least 8 characters.'
          : 'Describe how the concern was resolved in at least 8 characters.',
      );
    }
    const before = current.concern;
    if (before && before.status === status && before.note === note) return null;
    const label =
      status === 'open'
        ? 'Material concern recorded'
        : status === 'resolved'
          ? 'Material concern resolved'
          : 'No open material concern';
    push(label, note);
    return {
      revision: current.revision + 1,
      inspected: current.inspected,
      concern: { status, note, by: actorId, at },
      answers: current.answers,
      events,
    };
  }
  const key = ciiReviewFileKey(input.fileKey);
  if (!key) {
    throw new CiiReviewRecordError('Choose the evidence original to mark.');
  }
  const name =
    String(input.fileName ?? '')
      .trim()
      .slice(0, 300) || key;
  const inspected = { ...current.inspected };
  if (input.action === 'inspect') {
    if (inspected[key]) return null;
    inspected[key] = { name, by: actorId, at };
    push('Original inspected', name);
  } else {
    if (!inspected[key]) return null;
    delete inspected[key];
    push('Inspection withdrawn', name);
  }
  return {
    revision: current.revision + 1,
    inspected,
    concern: current.concern,
    answers: current.answers,
    events,
  };
}
