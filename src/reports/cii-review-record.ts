/**
 * CIEL PK Super Admin review record for the CII analyser (revised analyser: "Source packet" and
 * "Review decision"). It holds which evidence originals the reviewer inspected, any material
 * integrity or harm concern with its resolution, and a short event history.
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

export interface CiiReviewRecord {
  /** Bumped on every saved change; the editor sends the revision it read. */
  revision: number;
  inspected: Record<string, CiiReviewInspection>;
  concern: CiiReviewConcern | null;
  events: CiiReviewEvent[];
}

export type CiiReviewAction =
  | { action: 'inspect' | 'uninspect'; fileKey: string; fileName?: string }
  | {
      action: 'concern';
      concernStatus: CiiReviewConcernStatus;
      concernNote?: string;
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
  return { revision: 0, inspected: {}, concern: null, events: [] };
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
    events,
  };
}
