/**
 * One-time move of already-approved Community Service reports into the current R3 CII record
 * format, WITHOUT running the AI analyser and WITHOUT changing any approved score.
 *
 * Two kinds of old record exist:
 *  - legacy: approved before the CII v4.5 analyser existed. No `ciiV45Lock`; the approved score
 *    is the Section 11 number (`readCii`). It gets an R3 analysis + lock carrying that score.
 *  - relabel: approved (locked) under the R1 / R2 table. The lock, final CII and badge stay
 *    exactly as approved; only the section table is re-cut to the R3 criteria.
 *
 * Where the old record has no criterion marks for an R3 criterion, the approved points are
 * spread over the R3 criteria by weight and every such line says it was carried over. Section
 * and total points always add up to exactly the approved numbers. The original record is kept
 * under `legacyMigration` (admin-only: the non-admin redaction is a whitelist).
 */
import { createHash } from 'crypto';
import {
  CII_V45_ANCHOR_FACTORS,
  CII_V45_DIMENSIONS,
  CII_V45_L6_POLICY,
  CII_V45_RUBRIC_VERSION,
  type CiiV45Badge,
  type CiiV45DimensionDef,
  resolveCiiV45BadgeR3,
  resolveCiiV45Rubric,
} from './cii-v4-5.constants';
import {
  isCommunityAwardMedalReport,
  readCii,
  resolveDisplayCii,
  resolveScoringCii,
} from './community-award.util';
import { pickCiiV45DisplayBadge } from './cii-v4-5-display.util';

export const CII_R3_FORMAT_MIGRATION_ID = 'cii-r3-format-2026-12' as const;
const LEGACY_FINGERPRINT_PREFIX = 'legacy-carried-over:';

export interface CiiR3MigrationRow {
  id: string;
  status?: string | null;
  faculty_status?: string | null;
  admin_status?: string | null;
  adminApprovedAt?: Date | string | null;
  adminReviewedAt?: Date | string | null;
  adminReviewedBy?: string | null;
  section11?: Record<string, unknown> | null;
  ciiV45?: Record<string, unknown> | null;
  ciiV45Lock?: Record<string, unknown> | null;
}

export type CiiR3MigrationPlan =
  | {
      kind: 'legacy' | 'relabel';
      ciiV45: Record<string, unknown>;
      ciiV45Lock: Record<string, unknown>;
      /** The approved score before and after (identical by construction; re-checked by the caller). */
      score: number;
    }
  | { kind: 'skip'; reason: string };

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Rec)
    : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isLocked(lock: Rec | null): boolean {
  return lock?.locked === true || lock?.locked === 'true';
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Thousandths: every CII mark (weight x anchor factor) is exact at three decimals. */
const UNIT = 1000;
const toUnits = (v: number): number => Math.round((v + 1e-9) * UNIT);
const fromUnits = (u: number): number => u / UNIT;

/**
 * Splits `total` over parts in proportion to `weights`, each part capped at its weight, in
 * thousandths, so the parts add up to exactly `total`. `total` must not exceed the weights' sum.
 */
export function splitByWeight(total: number, weights: number[]): number[] {
  const totalU = toUnits(total);
  const capsU = weights.map(toUnits);
  const sumW = capsU.reduce((a, b) => a + b, 0);
  if (totalU < 0 || totalU > sumW) {
    throw new Error(`Cannot split ${total} over a maximum of ${sumW / UNIT}.`);
  }
  if (sumW === 0) return weights.map(() => 0);
  const raw = capsU.map((c) => (totalU * c) / sumW);
  const parts = raw.map(Math.floor);
  let left = totalU - parts.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    if (parts[i] < capsU[i]) {
      parts[i] += 1;
      left -= 1;
    }
  }
  return parts.map(fromUnits);
}

/** Highest anchor whose factor does not exceed the share earned: never overstates the mark. */
function anchorForShare(share: number): 0 | 1 | 2 | 3 | 4 {
  let best: 0 | 1 | 2 | 3 | 4 = 0;
  CII_V45_ANCHOR_FACTORS.forEach((f, i) => {
    if (f <= share + 1e-9) best = i as 0 | 1 | 2 | 3 | 4;
  });
  return best;
}

function carriedSection(
  dim: CiiV45DimensionDef,
  points: number,
  source: string,
): Rec {
  const marks = splitByWeight(
    points,
    dim.criteria.map((c) => c.weight),
  );
  const share = dim.maxPoints > 0 ? points / dim.maxPoints : 0;
  const anchor = anchorForShare(share);
  const shown = Math.round(points * 100) / 100;
  return {
    dimension: dim.id,
    name: dim.name,
    maximumPoints: dim.maxPoints,
    score: points,
    knownPoints: points,
    carriedOver: true,
    criterionScores: dim.criteria.map((c, i) => ({
      criterion: c.key,
      anchor,
      qualityAnchor: anchor,
      verificationStatus: 'NOT_APPLICABLE',
      sourceRefs: [],
      evidenceIds: [],
      reasoningSummary: `Carried over from the ${source} (${shown} / ${dim.maxPoints} for this section). The analyser was not re-run on this report.`,
      deductionReason: null,
      maximumPoints: c.weight,
      score: marks[i],
      aiScore: marks[i],
      carriedOver: true,
    })),
  };
}

function badgeLike(value: unknown): CiiV45Badge | null {
  const b = rec(value);
  return b && typeof b.name === 'string' ? (b as unknown as CiiV45Badge) : null;
}

function l6Minimums() {
  const P = CII_V45_L6_POLICY;
  return {
    cii: P.minimumCii,
    measuredChange: P.minimumMeasuredChange,
    sustainability: P.minimumSustainability,
    manualEvidence: P.minimumManualEvidence,
  };
}

/**
 * Re-cuts a stored R1 / R2 section table to the R3 dimensions. Sections whose criterion keys
 * already match R3 are kept as they are (with their AI reasoning); the others carry their
 * approved section points over the R3 criteria. R1 Dimension 6 (/10) and 9 (/5) swap maxima in
 * R3 (/5 and /10): their combined points are kept and re-split by each one's share.
 */
export function recutSectionsToR3(
  stored: Rec[],
  sourceLabel: string,
): Rec[] | null {
  const byDim = new Map(stored.map((s) => [String(s.dimension), s]));
  const pointsOf = (id: string): number | null => {
    const s = byDim.get(id);
    const v = finite(s?.score);
    return v === null ? null : Math.round(v * UNIT) / UNIT;
  };
  const sameKeys = (s: Rec | undefined, dim: CiiV45DimensionDef): boolean => {
    const keys = Array.isArray(s?.criterionScores)
      ? (s.criterionScores as Rec[]).map((c) => String(c.criterion))
      : [];
    const want = dim.criteria.map((c) => c.key);
    return keys.length === want.length && want.every((k) => keys.includes(k));
  };
  const max = (id: string): number | null =>
    finite(byDim.get(id)?.maximumPoints);

  // R1's Dimension 6 / 9 maxima differ from R3: keep their combined points.
  const r1Swap = max('6') === 10 && max('9') === 5;
  let r1Six: number | null = null;
  let r1Nine: number | null = null;
  if (r1Swap) {
    const s6 = pointsOf('6');
    const s9 = pointsOf('9');
    if (s6 === null || s9 === null) return null;
    const total = s6 + s9;
    const p6 = s6 / 10;
    const p9 = s9 / 5;
    const want6 = p6 + p9 > 0 ? (total * 5 * p6) / (5 * p6 + 10 * p9) : 0;
    const six = Math.min(5, total, Math.max(total - 10, want6));
    r1Six = fromUnits(toUnits(six));
    r1Nine = fromUnits(toUnits(total) - toUnits(r1Six));
  }

  const out: Rec[] = [];
  for (const dim of CII_V45_DIMENSIONS) {
    const s = byDim.get(dim.id);
    if (r1Swap && (dim.id === '6' || dim.id === '9')) {
      out.push(
        carriedSection(dim, dim.id === '6' ? r1Six! : r1Nine!, sourceLabel),
      );
      continue;
    }
    if (s && sameKeys(s, dim) && max(dim.id) === dim.maxPoints) {
      out.push({ ...s, name: dim.name });
      continue;
    }
    const pts = pointsOf(dim.id);
    if (pts === null || pts < 0 || pts > dim.maxPoints + 1e-9) return null;
    out.push(carriedSection(dim, pts, sourceLabel));
  }
  return out;
}

const sumSections = (sections: Rec[]): number =>
  fromUnits(sections.reduce((t, s) => t + toUnits(finite(s.score) ?? 0), 0));

function legacyPlan(row: CiiR3MigrationRow, now: string): CiiR3MigrationPlan {
  const lock = rec(row.ciiV45Lock);
  if (lock) {
    return {
      kind: 'skip',
      reason: 'approval in progress (unlocked CII lock present)',
    };
  }
  if (
    String(row.status || '')
      .trim()
      .toLowerCase() === 'closed'
  ) {
    return { kind: 'skip', reason: 'closed report' };
  }
  if (!isCommunityAwardMedalReport(row)) {
    return { kind: 'skip', reason: 'not an approved / published report' };
  }
  const score = readCii(row.section11 ?? undefined);
  if (score === null) {
    return { kind: 'skip', reason: 'approved report has no recorded score' };
  }

  const source = 'score approved before the CII analyser';
  const sectionPoints = splitByWeight(
    score,
    CII_V45_DIMENSIONS.map((d) => d.maxPoints),
  );
  const sections = CII_V45_DIMENSIONS.map((dim, i) =>
    carriedSection(dim, sectionPoints[i], source),
  );
  const ai = fromUnits(
    sections
      .filter((s) => s.dimension !== '7')
      .reduce((t, s) => t + toUnits(s.score as number), 0),
  );
  const evidence = sections.find((s) => s.dimension === '7')!;
  const badge = resolveCiiV45BadgeR3(score, false);
  const approvedAt =
    iso(row.adminApprovedAt) ?? iso(row.adminReviewedAt) ?? now;
  const approvedBy = String(row.adminReviewedBy || '').trim() || 'legacy';
  const fingerprint = `${LEGACY_FINGERPRINT_PREFIX}${row.id}`;
  const note =
    'Carried over from the score approved before the CII analyser. The analyser was not re-run.';
  const marker = {
    id: CII_R3_FORMAT_MIGRATION_ID,
    kind: 'legacy',
    migratedAt: now,
    approvedScore: score,
    source: 'section11',
  };
  const previous = rec(row.ciiV45);
  const ciiV45: Rec = {
    frameworkVersion: '5.0',
    reportId: row.id,
    inputFingerprint: fingerprint,
    inputCompleteness: {
      gaps: [],
      individualHours: [],
      mandatoryFieldsComplete: true,
    },
    claimInventory: [],
    evidenceAudit: [],
    sectionScores: sections,
    deductionLedger: [],
    extraMileUplift: {
      assessmentStatus: 'ASSESSED',
      items: [],
      total: 0,
      knownTotal: 0,
    },
    integrityPenalty: { points: 0, issues: [] },
    exceptionalFeature: null,
    adminEvidenceAssessment: {
      status: 'ASSESSED',
      assessorId: approvedBy,
      assessedAt: approvedAt,
      criteria: (evidence.criterionScores as Rec[]).map((c) => ({
        criterion: c.criterion,
        anchor: c.anchor,
        reasoningSummary: c.reasoningSummary,
        evidenceIds: [],
      })),
    },
    adminReviewReasons: [],
    strengths: [],
    developmentPriorities: [],
    analysisSummary: note,
    evidenceSummary: '',
    studentFeedback: '',
    knownBasePoints: score,
    aiReportScore: ai,
    adminEvidenceScore: evidence.score,
    baseCII: score,
    diagnosticCII: score,
    scoreStatus: 'FINAL',
    needsAdminReview: false,
    finalCII: score,
    recommendedBadge: badge.badge,
    diagnosticBadge: badge.badge,
    finalBadge: badge.badge,
    candidateBadge: badge.candidate,
    badgeStatus: badge.status,
    qualityGates: { L4: true, L5: true, L6: false },
    l6Assessment: {
      status:
        badge.status === 'L6_PENDING_QUALIFICATION'
          ? 'PENDING_QUALIFICATION'
          : 'NOT_REQUIRED',
      reasons:
        badge.status === 'L6_PENDING_QUALIFICATION'
          ? ['Sustained-impact qualification not yet confirmed']
          : [],
      minimums: l6Minimums(),
    },
    aiProposalScore: ai,
    moderated: false,
    publicationEligible: true,
    rubricVersion: CII_V45_RUBRIC_VERSION,
    rounding:
      'Carried over: the approved total is kept exactly and spread over the R3 sections and criteria by weight; no AI analysis was run.',
    computedAt: approvedAt,
    legacyMigration: {
      ...marker,
      ...(previous ? { supersededDraft: previous } : {}),
    },
  };
  const decision = {
    reportId: row.id,
    inputFingerprint: fingerprint,
    aiRecommendedScore: score,
    adminApprovedScore: score,
    scoreWasModerated: false,
    scoreModerationReason: null,
    badge: badge.badge?.name ?? null,
    adminId: approvedBy,
    approvedAt,
    note,
    rubricVersion: CII_V45_RUBRIC_VERSION,
    badgeStatus: badge.status,
    legacyMigration: CII_R3_FORMAT_MIGRATION_ID,
  };
  const ciiV45Lock: Rec = {
    locked: true,
    hash: createHash('sha256').update(JSON.stringify(decision)).digest('hex'),
    lockedAt: approvedAt,
    lockedByAdminId: approvedBy,
    adminNote: note,
    inputFingerprint: fingerprint,
    scoreStatusAtLock: 'FINAL',
    aiRecommendedScore: score,
    adminApprovedScore: score,
    scoreWasModerated: false,
    finalBadge: badge.badge,
    rubricVersion: CII_V45_RUBRIC_VERSION,
    candidateBadge: badge.candidate,
    badgeStatus: badge.status,
    l6Qualification: null,
    legacyMigration: marker,
  };
  return { kind: 'legacy', ciiV45, ciiV45Lock, score };
}

function relabelPlan(row: CiiR3MigrationRow, now: string): CiiR3MigrationPlan {
  const lock = rec(row.ciiV45Lock)!;
  const stored = rec(row.ciiV45);
  const approved =
    finite(lock.adminApprovedScore) ?? finite(stored?.finalCII) ?? null;
  if (approved === null) {
    return { kind: 'skip', reason: 'locked record has no approved score' };
  }
  if (!stored) {
    return { kind: 'skip', reason: 'locked record has no stored analysis' };
  }
  const sectionsIn = Array.isArray(stored.sectionScores)
    ? (stored.sectionScores as Rec[])
    : [];
  const fromVersion =
    (typeof stored.rubricVersion === 'string' && stored.rubricVersion) ||
    (sectionsIn.length
      ? resolveCiiV45Rubric(
          sectionsIn as unknown as Parameters<typeof resolveCiiV45Rubric>[0],
        ).version
      : 'unknown');
  const source = `approved ${fromVersion} section score`;

  let sections: Rec[] | null;
  if (sectionsIn.length) {
    sections = recutSectionsToR3(sectionsIn, source);
    if (!sections) {
      return {
        kind: 'skip',
        reason: 'stored section table is incomplete or out of range',
      };
    }
    const before = fromUnits(
      sectionsIn.reduce((t, s) => t + toUnits(finite(s.score) ?? 0), 0),
    );
    if (Math.abs(sumSections(sections) - before) > 0.0005) {
      return { kind: 'skip', reason: 'section points would not add up' };
    }
  } else {
    // An approved snapshot without a section table: spread its base points.
    const base = Math.min(100, Math.max(0, finite(stored.baseCII) ?? approved));
    const parts = splitByWeight(
      base,
      CII_V45_DIMENSIONS.map((d) => d.maxPoints),
    );
    sections = CII_V45_DIMENSIONS.map((dim, i) =>
      carriedSection(dim, parts[i], 'approved score'),
    );
  }

  const finalBadge = badgeLike(lock.finalBadge) ?? badgeLike(stored.finalBadge);
  const pendingL6 = lock.badgeStatus === 'L6_PENDING_QUALIFICATION';
  const badgeStatus = pendingL6
    ? 'L6_PENDING_QUALIFICATION'
    : finalBadge
      ? 'AWARDED'
      : null;
  const marker = {
    id: CII_R3_FORMAT_MIGRATION_ID,
    kind: 'relabel',
    migratedAt: now,
    fromRubricVersion: fromVersion,
    approvedScore: approved,
  };
  const ciiV45: Rec = {
    ...stored,
    sectionScores: sections,
    rubricVersion: CII_V45_RUBRIC_VERSION,
    candidateBadge: badgeLike(stored.candidateBadge) ?? finalBadge,
    badgeStatus,
    l6Assessment: rec(stored.l6Assessment) ?? {
      status:
        finalBadge?.level === 6
          ? 'QUALIFIED'
          : pendingL6
            ? 'PENDING_QUALIFICATION'
            : 'NOT_REQUIRED',
      reasons: [],
      minimums: l6Minimums(),
    },
    aiProposalScore:
      finite(stored.aiProposalScore) ?? finite(stored.aiReportScore),
    moderated: stored.moderated === true,
    legacyMigration: {
      ...marker,
      original: {
        rubricVersion: stored.rubricVersion ?? null,
        sectionScores: stored.sectionScores ?? null,
        candidateBadge: stored.candidateBadge ?? null,
        badgeStatus: stored.badgeStatus ?? null,
        l6Assessment: stored.l6Assessment ?? null,
        aiProposalScore: stored.aiProposalScore ?? null,
        moderated: stored.moderated ?? null,
      },
    },
  };
  const ciiV45Lock: Rec = {
    ...lock,
    rubricVersion: CII_V45_RUBRIC_VERSION,
    candidateBadge: badgeLike(lock.candidateBadge) ?? finalBadge,
    badgeStatus,
    legacyMigration: {
      ...marker,
      original: {
        rubricVersion: lock.rubricVersion ?? null,
        candidateBadge: lock.candidateBadge ?? null,
        badgeStatus: lock.badgeStatus ?? null,
      },
    },
  };
  return { kind: 'relabel', ciiV45, ciiV45Lock, score: approved };
}

/**
 * Decides what (if anything) to write for one report. Pure: the caller re-checks the published
 * score and badge with the app's own readers before writing.
 */
export function planCiiR3FormatMigration(
  row: CiiR3MigrationRow,
  now: string,
): CiiR3MigrationPlan {
  const cii = rec(row.ciiV45);
  if (cii && rec(cii.legacyMigration)) {
    return { kind: 'skip', reason: 'already migrated' };
  }
  const lock = rec(row.ciiV45Lock);
  if (isLocked(lock)) {
    if (cii?.rubricVersion === CII_V45_RUBRIC_VERSION) {
      return { kind: 'skip', reason: 'already in the R3 format' };
    }
    return relabelPlan(row, now);
  }
  return legacyPlan(row, now);
}

/** True for a stored analysis this migration produced (carried-over marks, not an AI run). */
export function isCarriedOverCiiRecord(ciiV45: unknown): boolean {
  return Boolean(rec(rec(ciiV45)?.legacyMigration));
}

type PublishedView = {
  display: number | null;
  scoring: number | null;
  badge: string | null;
};

function publishedView(
  section11: CiiR3MigrationRow['section11'],
  ciiV45: unknown,
  ciiV45Lock: unknown,
): PublishedView {
  const source = {
    section11: section11 ?? null,
    ciiV45: (rec(ciiV45) ?? null) as never,
    ciiV45Lock: (rec(ciiV45Lock) ?? null) as never,
  };
  return {
    display: resolveDisplayCii(source),
    scoring: resolveScoringCii(source),
    // Walls / certificates read the stored badge; the ranking studio reads the lock's first.
    badge: [
      pickCiiV45DisplayBadge(rec(ciiV45), rec(ciiV45Lock) as never)?.name ??
        null,
      badgeLike(rec(ciiV45Lock)?.finalBadge)?.name ?? null,
      rec(ciiV45Lock)?.badgeStatus === 'L6_PENDING_QUALIFICATION'
        ? 'L6 pending'
        : '',
    ].join(' | '),
  };
}

/**
 * Re-reads the approved score (and, for an approved R1 / R2 lock, the badge) through the same
 * functions every published view uses, before and after. Returns why a plan must not be written,
 * or null when nothing a student, faculty, partner, ranking or certificate sees would change
 * except a legacy report gaining its band badge.
 */
export function publishedScoreChange(
  row: CiiR3MigrationRow,
  plan: Extract<CiiR3MigrationPlan, { kind: 'legacy' | 'relabel' }>,
): string | null {
  const before = publishedView(row.section11, row.ciiV45, row.ciiV45Lock);
  const after = publishedView(row.section11, plan.ciiV45, plan.ciiV45Lock);
  if (before.scoring !== after.scoring) {
    return `approved score would change (${before.scoring} -> ${after.scoring})`;
  }
  if (after.display !== after.scoring) {
    return `displayed score would not be the approved one (${after.display} vs ${after.scoring})`;
  }
  if (plan.kind === 'relabel') {
    if (before.display !== after.display) {
      return `displayed score would change (${before.display} -> ${after.display})`;
    }
    if (before.badge !== after.badge) {
      return `badge would change (${before.badge} -> ${after.badge})`;
    }
  }
  return null;
}
