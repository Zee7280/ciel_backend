import {
  CII_V45_DIMENSIONS,
  CII_V45_LEGACY_DIMENSIONS_R1,
  CII_V45_LEGACY_RUBRIC_VERSION,
  CII_V45_R2_DIMENSIONS,
  CII_V45_R2_RUBRIC_VERSION,
  CII_V45_RUBRIC_VERSION,
  type CiiV45CriterionScore,
  type CiiV45DimensionDef,
  type CiiV45EvaluatorPayload,
  assessCiiV45L6,
  computeCiiV45Result,
} from './cii-v4-5.constants';
import {
  type CiiR3MigrationRow,
  isCarriedOverCiiRecord,
  planCiiR3FormatMigration,
  publishedScoreChange,
  recutSectionsToR3,
  splitByWeight,
} from './cii-r3-format-migration.util';
import { resolveDisplayCii, resolveScoringCii } from './community-award.util';
import {
  pickCiiV45DisplayBadge,
  pickCiiV45DisplayScore,
} from './cii-v4-5-display.util';
import { redactCiiV45Fields } from './cii-v4-5-redaction.util';
import { buildNpePackageRecord } from '../ranking/npe-ranking-eligibility';
import type { StudentReport } from './entities/student-report.entity';

const NOW = '2026-12-03T10:00:00.000Z';
type Rec = Record<string, unknown>;
type Plan = Extract<
  ReturnType<typeof planCiiR3FormatMigration>,
  { kind: 'legacy' | 'relabel' }
>;

function approvedRow(
  extra: Partial<CiiR3MigrationRow> = {},
): CiiR3MigrationRow {
  return {
    id: '7d0b6a4e-1111-4222-8333-444455556666',
    status: 'verified',
    faculty_status: 'approved',
    admin_status: 'approved',
    adminApprovedAt: new Date('2026-06-15T08:00:00Z'),
    adminReviewedBy: 'admin-7',
    section11: { ai_generated_impact_score: 72 },
    ciiV45: null,
    ciiV45Lock: null,
    ...extra,
  };
}

function migrated(row: CiiR3MigrationRow): Plan {
  const plan = planCiiR3FormatMigration(row, NOW);
  if (plan.kind === 'skip') throw new Error(`skipped: ${plan.reason}`);
  return plan;
}

const sections = (cii: Rec) => cii.sectionScores as Rec[];
const crits = (s: Rec) => s.criterionScores as Rec[];
const sum = (xs: number[]) =>
  Math.round(xs.reduce((a, b) => a + b, 0) * 1000) / 1000;

/** Every section/criterion uses the R3 table and adds up exactly. */
function expectR3Shape(cii: Rec) {
  expect(cii.rubricVersion).toBe(CII_V45_RUBRIC_VERSION);
  const secs = sections(cii);
  expect(secs.map((s) => s.dimension)).toEqual(
    CII_V45_DIMENSIONS.map((d) => d.id),
  );
  for (const dim of CII_V45_DIMENSIONS) {
    const s = secs.find((x) => x.dimension === dim.id)!;
    expect(s.maximumPoints).toBe(dim.maxPoints);
    expect(s.name).toBe(dim.name);
    expect(crits(s).map((c) => c.criterion)).toEqual(
      dim.criteria.map((c) => c.key),
    );
    expect(s.score as number).toBeLessThanOrEqual(dim.maxPoints);
    expect(s.score as number).toBeGreaterThanOrEqual(0);
    if (s.carriedOver) {
      expect(sum(crits(s).map((c) => c.score as number))).toBe(s.score);
      for (const c of crits(s)) {
        expect(c.score as number).toBeLessThanOrEqual(
          c.maximumPoints as number,
        );
        expect(String(c.reasoningSummary)).toMatch(/Carried over/);
      }
    }
  }
}

/** A real stored R1/R2 analysis, approved the way the old approve path did it. */
function lockedAnalysis(
  table: CiiV45DimensionDef[],
  anchorFor: (dim: string, i: number) => 0 | 1 | 2 | 3 | 4,
  uplift = 0,
) {
  const payload: CiiV45EvaluatorPayload = {
    frameworkVersion: '5.0',
    reportId: 'r-1',
    inputFingerprint: 'fp-real',
    inputCompleteness: {
      gaps: [],
      individualHours: [
        {
          studentId: 's1',
          hours: 20,
          requiredHours: 16,
          verified: true,
          recordComplete: true,
        },
      ],
      mandatoryFieldsComplete: true,
    },
    claimInventory: [],
    evidenceAudit: [],
    sectionScores: table.map((dim) => ({
      dimension: dim.id,
      criterionScores: dim.criteria.map(
        ({ key }, i): CiiV45CriterionScore => ({
          criterion: key,
          anchor: anchorFor(dim.id, i),
          qualityAnchor: anchorFor(dim.id, i),
          verificationStatus: dim.id === '7' ? 'ADMIN_VERIFIED' : 'AI_REPORT',
          sourceRefs: ['s1'],
          evidenceIds: [],
          reasoningSummary: `AI reasoning for ${key}`,
        }),
      ),
    })),
    deductionLedger: [],
    extraMileUplift: {
      assessmentStatus: 'ASSESSED',
      items: uplift
        ? [
            {
              category: 'effort',
              points: uplift,
              studentId: 's1',
              beyondBaseJustification: 'Extra sessions beyond the base plan',
              adminVerified: true,
              evidenceIds: ['e1'],
            },
          ]
        : [],
    },
    integrityPenalty: { points: 0, issues: [] },
    exceptionalFeature: null,
    adminReviewReasons: [],
    strengths: ['Strong attendance'],
    developmentPriorities: [],
    analysisSummary: 'Old analysis',
    evidenceSummary: '',
    studentFeedback: 'Keep going',
  };
  const d7 = payload.sectionScores.find((s) => s.dimension === '7')!;
  payload.adminEvidenceAssessment = {
    status: 'ASSESSED',
    assessorId: 'admin-1',
    assessedAt: '2026-05-01T00:00:00Z',
    criteria: d7.criterionScores.map((c) => ({
      criterion: c.criterion,
      anchor: c.anchor as 0 | 1 | 2 | 3 | 4,
      reasoningSummary: c.reasoningSummary,
      evidenceIds: [],
    })),
  };
  const result = computeCiiV45Result(payload);
  expect(result.scoreStatus).toBe('FINAL');
  const score = result.finalCII!;
  const finalBadge = result.recommendedBadge;
  return {
    ciiV45: { ...result, finalCII: score, finalBadge } as unknown as Rec,
    ciiV45Lock: {
      locked: true,
      hash: 'a'.repeat(64),
      lockedAt: '2026-05-02T00:00:00.000Z',
      lockedByAdminId: 'admin-1',
      inputFingerprint: 'fp-real',
      scoreStatusAtLock: 'FINAL',
      aiRecommendedScore: score,
      adminApprovedScore: score,
      scoreWasModerated: false,
      finalBadge,
    } as Rec,
  };
}

describe('splitByWeight', () => {
  it('adds up exactly and never exceeds a part maximum', () => {
    for (const total of [0, 0.5, 33.333, 72, 99.999, 100]) {
      const parts = splitByWeight(
        total,
        CII_V45_DIMENSIONS.map((d) => d.maxPoints),
      );
      expect(sum(parts)).toBe(Math.round(total * 1000) / 1000);
      parts.forEach((p, i) =>
        expect(p).toBeLessThanOrEqual(CII_V45_DIMENSIONS[i].maxPoints),
      );
    }
    expect(splitByWeight(7.65, [2.5, 2.5, 2.5, 2.5])).toEqual([
      1.913, 1.913, 1.912, 1.912,
    ]);
    expect(() => splitByWeight(11, [5, 5])).toThrow();
  });
});

describe('legacy approved report (Section 11 score only) -> R3 record, same score', () => {
  it('builds an R3 analysis and lock that publish exactly the approved score', () => {
    const row = approvedRow();
    const plan = migrated(row);
    expect(plan.kind).toBe('legacy');
    expectR3Shape(plan.ciiV45);
    expect(sum(sections(plan.ciiV45).map((s) => s.score as number))).toBe(72);
    expect(plan.ciiV45.finalCII).toBe(72);
    expect(plan.ciiV45Lock).toMatchObject({
      locked: true,
      adminApprovedScore: 72,
      aiRecommendedScore: 72,
      rubricVersion: CII_V45_RUBRIC_VERSION,
      badgeStatus: 'AWARDED',
      lockedAt: '2026-06-15T08:00:00.000Z',
      lockedByAdminId: 'admin-7',
      scoreStatusAtLock: 'FINAL',
    });
    expect((plan.ciiV45Lock.finalBadge as Rec).name).toBe(
      'Developing Impact Contributor',
    );
    expect(publishedScoreChange(row, plan)).toBeNull();

    // Every reader the app uses for the published number agrees with the old one.
    const after = {
      section11: row.section11,
      ciiV45: plan.ciiV45,
      ciiV45Lock: plan.ciiV45Lock,
    };
    expect(resolveDisplayCii(after as never)).toBe(72);
    expect(resolveScoringCii(after as never)).toBe(72);
    expect(pickCiiV45DisplayScore(plan.ciiV45, plan.ciiV45Lock as never)).toBe(
      72,
    );
    const asReport = (r: object) =>
      ({
        ...r,
        reportSubmittedAt: new Date('2026-06-01T00:00:00Z'),
      }) as unknown as StudentReport;
    const npeBefore = buildNpePackageRecord(asReport(row));
    const npeAfter = buildNpePackageRecord(asReport({ ...row, ...after }));
    expect(npeBefore.cii).toBe(72);
    expect(npeAfter.cii).toBe(72);
    expect(npeAfter.ciiLocked).toBe(true);
  });

  it('reads the score the same way the published views did (cii_index, strings, rounding)', () => {
    const plan = migrated(
      approvedRow({ section11: { cii_index: { totalScore: '81.6' } } }),
    );
    expect(plan.score).toBe(82);
    expect((plan.ciiV45Lock.finalBadge as Rec).code).toBe('L5');
  });

  it('a 90+ legacy score keeps its number with L6 pending; the sections meet the L6 minima', () => {
    const plan = migrated(
      approvedRow({ section11: { ai_generated_impact_score: 93 } }),
    );
    expect(plan.ciiV45Lock.adminApprovedScore).toBe(93);
    expect(plan.ciiV45Lock.finalBadge).toBeNull();
    expect(plan.ciiV45Lock.badgeStatus).toBe('L6_PENDING_QUALIFICATION');
    expect(
      pickCiiV45DisplayBadge(plan.ciiV45, plan.ciiV45Lock as never),
    ).toBeNull();
    const l6 = assessCiiV45L6(93, sections(plan.ciiV45) as never, {
      observedRetention: true,
      communityOwnership: true,
      externalCorroboration: true,
      sourceRef: 'Follow-up visit',
    });
    expect(l6.status).toBe('QUALIFIED');
  });

  it('sets aside an unapproved analyser draft (kept for audit) and publishes the approved score', () => {
    const draft = lockedAnalysis(CII_V45_DIMENSIONS, () => 1).ciiV45;
    const row = approvedRow({ ciiV45: draft });
    // Today the walls show the draft number, while ranking uses the approved one.
    expect(resolveDisplayCii(row as never)).not.toBe(72);
    const plan = migrated(row);
    expect((plan.ciiV45.legacyMigration as Rec).supersededDraft).toEqual(draft);
    expect(publishedScoreChange(row, plan)).toBeNull();
    expect(
      resolveDisplayCii({
        section11: row.section11,
        ciiV45: plan.ciiV45,
        ciiV45Lock: plan.ciiV45Lock,
      } as never),
    ).toBe(72);
  });

  it('leaves alone what is not an approved legacy report', () => {
    const reason = (r: Partial<CiiR3MigrationRow>) => {
      const p = planCiiR3FormatMigration(approvedRow(r), NOW);
      return p.kind === 'skip' ? p.reason : p.kind;
    };
    expect(reason({ status: 'submitted', admin_status: 'pending' })).toMatch(
      /not an approved/,
    );
    expect(reason({ status: 'closed' })).toBe('closed report');
    expect(reason({ faculty_status: 'pending' })).toMatch(/not an approved/);
    expect(reason({ section11: { verified_narrative: 'x' } })).toMatch(
      /no recorded score/,
    );
    expect(reason({ ciiV45Lock: { locked: false } })).toMatch(/in progress/);
    const done = migrated(approvedRow());
    expect(reason({ ciiV45: done.ciiV45, ciiV45Lock: done.ciiV45Lock })).toBe(
      'already migrated',
    );
    expect(reason({ ciiV45: done.ciiV45, ciiV45Lock: null })).toBe(
      'already migrated',
    );
  });

  it('non-admin viewers never receive the migration record or the set-aside draft', () => {
    const plan = migrated(
      approvedRow({ ciiV45: { finalCII: 40, sectionScores: [] } }),
    );
    const out = redactCiiV45Fields(plan.ciiV45, plan.ciiV45Lock as never);
    expect(JSON.stringify(out)).not.toMatch(
      /legacyMigration|supersededDraft|Carried over/,
    );
    expect(out.ciiV45?.finalCII).toBe(72);
    expect(out.ciiV45?.sectionScores).toHaveLength(10);
    expect(isCarriedOverCiiRecord(plan.ciiV45)).toBe(true);
  });
});

describe('approved R1 / R2 lock -> R3 section table, approval untouched', () => {
  const anchors = (dim: string, i: number) =>
    ((dim.length + i) % 5) as 0 | 1 | 2 | 3 | 4;

  it.each([
    ['R2', CII_V45_R2_DIMENSIONS, CII_V45_R2_RUBRIC_VERSION],
    ['R1', CII_V45_LEGACY_DIMENSIONS_R1, CII_V45_LEGACY_RUBRIC_VERSION],
  ])(
    '%s: same final CII, lock hash, badge and section-point total',
    (_n, table, version) => {
      const { ciiV45, ciiV45Lock } = lockedAnalysis(table, anchors, 1.25);
      expect(ciiV45.rubricVersion).toBe(version);
      const row = approvedRow({ ciiV45, ciiV45Lock, section11: null });
      const plan = migrated(row);
      expect(plan.kind).toBe('relabel');
      expectR3Shape(plan.ciiV45);
      for (const key of [
        'finalCII',
        'baseCII',
        'diagnosticCII',
        'aiReportScore',
        'adminEvidenceScore',
        'finalBadge',
        'qualityGates',
        'extraMileUplift',
        'strengths',
      ]) {
        expect(plan.ciiV45[key]).toEqual(ciiV45[key]);
      }
      for (const key of [
        'hash',
        'adminApprovedScore',
        'aiRecommendedScore',
        'finalBadge',
        'lockedAt',
        'inputFingerprint',
      ]) {
        expect(plan.ciiV45Lock[key]).toEqual(ciiV45Lock[key]);
      }
      const before = sum(
        (ciiV45.sectionScores as Rec[]).map((s) => s.score as number),
      );
      expect(sum(sections(plan.ciiV45).map((s) => s.score as number))).toBe(
        before,
      );
      expect(publishedScoreChange(row, plan)).toBeNull();
      // The original table is kept for the audit trail.
      expect(
        ((plan.ciiV45.legacyMigration as Rec).original as Rec).sectionScores,
      ).toEqual(ciiV45.sectionScores);
      expect((plan.ciiV45Lock.legacyMigration as Rec).fromRubricVersion).toBe(
        version,
      );
      // Evidence (Dimension 7) has the same criteria in every table: kept with its own marks.
      const d7 = sections(plan.ciiV45).find((s) => s.dimension === '7')!;
      expect(d7.carriedOver).toBeUndefined();
      expect(d7).toEqual({
        ...(ciiV45.sectionScores as Rec[]).find((s) => s.dimension === '7')!,
        name: d7.name,
      });
    },
  );

  it('R2: Partnership and Sustainability keep the AI criterion marks (same R3 criteria)', () => {
    const { ciiV45, ciiV45Lock } = lockedAnalysis(
      CII_V45_R2_DIMENSIONS,
      anchors,
    );
    const plan = migrated(approvedRow({ ciiV45, ciiV45Lock }));
    for (const id of ['6', '9']) {
      const s = sections(plan.ciiV45).find((x) => x.dimension === id)!;
      expect(s.carriedOver).toBeUndefined();
      expect(crits(s)[0].reasoningSummary).toMatch(/^AI reasoning/);
    }
    expect(
      sections(plan.ciiV45).find((x) => x.dimension === '1')!.carriedOver,
    ).toBe(true);
  });

  it('R1: Partnership (/10) and Sustainability (/5) move to /5 and /10 and keep their combined points', () => {
    const stored = CII_V45_LEGACY_DIMENSIONS_R1.map((d) => ({
      dimension: d.id,
      maximumPoints: d.maxPoints,
      score: d.id === '6' ? 10 : d.id === '9' ? 0 : d.maxPoints / 2,
      criterionScores: d.criteria.map((c) => ({ criterion: c.key })),
    }));
    const out = recutSectionsToR3(stored, 'test')!;
    const six = out.find((s) => s.dimension === '6')!;
    const nine = out.find((s) => s.dimension === '9')!;
    expect(six.score).toBe(5);
    expect(nine.score).toBe(5);
    expect(six.maximumPoints).toBe(5);
    expect(nine.maximumPoints).toBe(10);
  });

  it('a lock that is already R3 is left alone', () => {
    const { ciiV45, ciiV45Lock } = lockedAnalysis(CII_V45_DIMENSIONS, anchors);
    const p = planCiiR3FormatMigration(
      approvedRow({ ciiV45, ciiV45Lock }),
      NOW,
    );
    expect(p).toEqual({ kind: 'skip', reason: 'already in the R3 format' });
  });

  it('refuses a plan whose published score would differ', () => {
    const { ciiV45, ciiV45Lock } = lockedAnalysis(
      CII_V45_R2_DIMENSIONS,
      anchors,
    );
    const row = approvedRow({ ciiV45, ciiV45Lock });
    const plan = migrated(row);
    const tampered = {
      ...plan,
      ciiV45Lock: { ...plan.ciiV45Lock, adminApprovedScore: 1 },
    };
    expect(publishedScoreChange(row, tampered)).toMatch(/score/);
    const badge = {
      ...plan,
      ciiV45Lock: {
        ...plan.ciiV45Lock,
        finalBadge: { name: 'Other', level: 1 },
      },
    };
    expect(publishedScoreChange(row, badge)).toMatch(/badge would change/);
  });
});
