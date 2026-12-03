import { bootHarness, Harness, E2eUser } from './e2e/harness';
import { UserRole } from '../src/users/enums/user-role.enum';
import { StudentReport } from '../src/reports/entities/student-report.entity';
import { CiiR3FormatMigrationService } from '../src/reports/cii-r3-format-migration.service';
import {
  CII_V45_R2_DIMENSIONS,
  CII_V45_RUBRIC_VERSION,
  type CiiV45CriterionScore,
  type CiiV45EvaluatorPayload,
  computeCiiV45Result,
} from '../src/reports/cii-v4-5.constants';

/**
 * Approved reports move into the R3 CII record format on boot, with no AI call and no score
 * change. Real Nest app + real Postgres scratch DB; fictional people and reports.
 */
describe('CII R3 format migration (real app + Postgres)', () => {
  let h: Harness;
  let admin: E2eUser;
  let student: E2eUser;
  let svc: CiiR3FormatMigrationService;
  const repo = () => h.ds.getRepository(StudentReport);

  beforeAll(async () => {
    h = await bootHarness();
    svc = h.app.get(CiiR3FormatMigrationService);
    admin = await h.makeUser(UserRole.SUPER_ADMIN);
    student = await h.makeUser(UserRole.STUDENT);
  });
  afterAll(async () => {
    await h.app.close();
  });

  type Rec = Record<string, unknown>;
  const approved = {
    status: 'verified',
    faculty_status: 'approved',
    admin_status: 'approved',
    partner_status: 'approved',
    adminApprovedAt: new Date('2026-06-15T08:00:00Z'),
  };
  const insert = async (fields: Partial<StudentReport>) => {
    const saved = await repo().save(
      repo().create({ studentId: student.id, ...fields }),
    );
    return saved.id;
  };
  const raw = async (id: string): Promise<Rec> => {
    const rows: Rec[] = await h.ds.query(
      `SELECT "ciiV45", "ciiV45Lock", section11, status, "updatedAt" FROM student_reports WHERE id = $1`,
      [id],
    );
    return rows[0];
  };

  const r2Locked = () => {
    const payload: CiiV45EvaluatorPayload = {
      frameworkVersion: '5.0',
      reportId: 'r2',
      inputFingerprint: 'fp-r2',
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
      sectionScores: CII_V45_R2_DIMENSIONS.map((dim) => ({
        dimension: dim.id,
        criterionScores: dim.criteria.map(
          ({ key }, i): CiiV45CriterionScore => ({
            criterion: key,
            anchor: i % 2 ? 3 : 2,
            qualityAnchor: i % 2 ? 3 : 2,
            verificationStatus: dim.id === '7' ? 'ADMIN_VERIFIED' : 'AI_REPORT',
            sourceRefs: [],
            evidenceIds: [],
            reasoningSummary: `AI reasoning ${key}`,
          }),
        ),
      })),
      deductionLedger: [],
      extraMileUplift: { assessmentStatus: 'ASSESSED', items: [] },
      integrityPenalty: { points: 0, issues: [] },
      exceptionalFeature: null,
      adminReviewReasons: [],
      strengths: [],
      developmentPriorities: [],
      analysisSummary: 'R2 analysis',
      evidenceSummary: '',
      studentFeedback: '',
    };
    const d7 = payload.sectionScores.find((s) => s.dimension === '7')!;
    payload.adminEvidenceAssessment = {
      status: 'ASSESSED',
      assessorId: admin.id,
      assessedAt: '2026-05-01T00:00:00Z',
      criteria: d7.criterionScores.map((c) => ({
        criterion: c.criterion,
        anchor: c.anchor as 2 | 3,
        reasoningSummary: c.reasoningSummary,
        evidenceIds: [],
      })),
    };
    const result = computeCiiV45Result(payload);
    const score = result.finalCII!;
    return {
      ciiV45: {
        ...result,
        finalCII: score,
        finalBadge: result.recommendedBadge,
      } as unknown as Rec,
      ciiV45Lock: {
        locked: true,
        hash: 'b'.repeat(64),
        lockedAt: '2026-05-02T00:00:00.000Z',
        lockedByAdminId: admin.id,
        inputFingerprint: 'fp-r2',
        scoreStatusAtLock: 'FINAL' as const,
        aiRecommendedScore: score,
        adminApprovedScore: score,
        scoreWasModerated: false,
        finalBadge: result.recommendedBadge,
      },
    };
  };

  it('dry-run reports what it would do and writes nothing; apply migrates once and keeps every score', async () => {
    const legacy72 = await insert({
      ...approved,
      section11: { ai_generated_impact_score: 72 },
    });
    const legacy93 = await insert({
      ...approved,
      section11: {
        cii_index: { totalScore: 93 },
      } as StudentReport['section11'],
    });
    const r2 = r2Locked();
    const locked = await insert({
      ...approved,
      ciiV45: r2.ciiV45,
      ciiV45Lock: r2.ciiV45Lock,
    } as Partial<StudentReport>);
    const pending = await insert({
      status: 'submitted',
      faculty_status: 'approved',
      admin_status: 'pending',
      section11: { ai_generated_impact_score: 55 },
    });
    const noScore = await insert({
      ...approved,
      section11: { verified_narrative: 'Approved without a score' },
    });
    const ids = [legacy72, legacy93, locked, pending, noScore];
    const before = await Promise.all(ids.map(raw));

    const dry = await svc.run('dry-run', { ids });
    expect(dry.migrated).toEqual({ legacy: 2, relabel: 1 });
    expect(dry.skipped['approved report has no recorded score']).toBe(1);
    expect(dry.refused).toEqual({});
    expect(await Promise.all(ids.map(raw))).toEqual(before);

    // Before: the admin CII breakdown has nothing for a legacy report.
    expect(
      (
        await h
          .as(admin)
          .get(`/admin/community-service/reports/${legacy72}/cii-v4-5`)
      ).status,
    ).toBe(404);

    const applied = await svc.run('apply', { ids });
    expect(applied.migrated).toEqual({ legacy: 2, relabel: 1 });
    expect(applied.raced).toBe(0);

    const a = await raw(legacy72);
    const lockA = a.ciiV45Lock as Rec;
    expect((a.ciiV45 as Rec).rubricVersion).toBe(CII_V45_RUBRIC_VERSION);
    expect(lockA).toMatchObject({
      locked: true,
      adminApprovedScore: 72,
      badgeStatus: 'AWARDED',
    });
    expect((lockA.finalBadge as Rec).code).toBe('L4');
    expect(a.section11).toEqual(before[0].section11);
    // Raw SQL write: the report's own "last updated" time is left alone.
    expect(a.updatedAt).toEqual(before[0].updatedAt);

    const b = await raw(legacy93);
    expect(b.ciiV45Lock).toMatchObject({
      adminApprovedScore: 93,
      finalBadge: null,
      badgeStatus: 'L6_PENDING_QUALIFICATION',
    });

    const c = await raw(locked);
    const lockBefore = before[2].ciiV45Lock as Rec;
    const lockC = c.ciiV45Lock as Rec;
    for (const k of ['hash', 'adminApprovedScore', 'finalBadge', 'lockedAt']) {
      expect(lockC[k]).toEqual(lockBefore[k]);
    }
    expect((c.ciiV45 as Rec).finalCII).toEqual(
      (before[2].ciiV45 as Rec).finalCII,
    );
    expect((c.ciiV45 as Rec).rubricVersion).toBe(CII_V45_RUBRIC_VERSION);

    expect(await raw(pending)).toEqual(before[3]);
    expect(await raw(noScore)).toEqual(before[4]);

    // Idempotent: a second boot finds nothing left to migrate.
    const again = await svc.run('apply', { ids });
    expect(again.migrated).toEqual({ legacy: 0, relabel: 0 });
    expect(await raw(legacy72)).toEqual(a);

    // After: the legacy report is in the admin CII flow with its approved score.
    const breakdown = await h
      .as(admin)
      .get(`/admin/community-service/reports/${legacy72}/cii-v4-5`);
    expect(breakdown.status).toBe(200);
    expect(JSON.stringify(breakdown.body)).toContain('72');

    // The student sees the same score, never the migration record.
    const own = await h.as(student).get(`/students/reports/${legacy72}`);
    expect(own.status).toBe(200);
    const body = JSON.stringify(own.body);
    expect(body).not.toMatch(/legacyMigration|supersededDraft|Carried over/);
    const ownData = (own.body as { data?: Rec }).data ?? (own.body as Rec);
    expect((ownData.ciiV45 as Rec | undefined)?.finalCII).toBe(72);
  });

  it('a carried-over record cannot be re-approved or have marks reviewed without a fresh analysis', async () => {
    const id = await insert({
      ...approved,
      section11: { ai_generated_impact_score: 64 },
    });
    await svc.run('apply', { ids: [id] });
    // An Admin unlock reopens the record: the carried-over marks are not an AI analysis.
    await h.ds.query(
      `UPDATE student_reports SET "ciiV45Lock" = NULL WHERE id = $1`,
      [id],
    );
    const approve = await h
      .as(admin)
      .post(`/admin/community-service/reports/${id}/cii-v4-5/approve`)
      .send({ note: 'x' });
    expect(approve.status).toBe(400);
    expect(JSON.stringify(approve.body)).toMatch(/carried over/);
    const moderate = await h
      .as(admin)
      .post(`/admin/community-service/reports/${id}/cii-v4-5/moderate`)
      .send({
        dimension: '1',
        criterionEdits: { hoursRequirement: 4 },
        reason: 'x',
        expectedRevision: 0,
      });
    expect(moderate.status).toBe(400);
    expect(JSON.stringify(moderate.body)).toMatch(/carried over/);
    // And it is never picked up again by the migration.
    const next = await svc.run('apply', { ids: [id] });
    expect(next.migrated).toEqual({ legacy: 0, relabel: 0 });
  });

  it('every report in the database (other suites included) passes the score check: nothing refused', async () => {
    const all = await svc.run('dry-run');
    expect(all.refused).toEqual({});
    expect(all.raced).toBe(0);
  });
});
