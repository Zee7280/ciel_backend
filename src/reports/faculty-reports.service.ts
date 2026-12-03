import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  In,
  Repository,
  SelectQueryBuilder,
  WhereExpressionBuilder,
} from 'typeorm';
import * as crypto from 'crypto';
import {
  applyCiiReviewAction,
  CiiReviewRecordError,
  readCiiReviewRecord,
  type CiiReviewConcernStatus,
  type CiiReviewRecord,
} from './cii-review-record';
import { StudentReport } from './entities/student-report.entity';
import { StudentReportsService } from './student-reports.service';
import { FacultyService } from '../faculty/faculty.service';
import { AiService, EvidenceInspection } from '../ai/ai.service';
import { computeReportProgress } from './report-progress.util';
import {
  buildCielPkAiEvaluationPayloadV45,
  buildCiiV45InputCompletenessFromEvalPayload,
  computeCiiV45InputFingerprint,
  CielPkAiEvaluationPayloadV45,
} from './build-ciel-pk-ai-evaluation-payload.util';
import {
  applyAdminEvidenceAssessment,
  assessCiiV45L6,
  completeAdminEvidenceCriteria,
  computeCiiV45Result,
  normalizeCiiV5AiPayload,
  resolveBadgeForScore,
  resolveCiiV45BadgeR3,
  resolveCiiV45Rubric,
  CII_V45_ANCHOR_FACTORS,
  CII_V45_EVIDENCE_DIMENSION,
  CII_V45_RUBRIC_VERSION,
  CiiV45AdminModeration,
  CiiV45Anchor,
  CiiV45EvaluatorPayload,
  CiiV45L6Confirmations,
  CiiV45Result,
  CiiV45ValidationError,
} from './cii-v4-5.constants';
import {
  pickCiiV45DisplayBadge,
  pickCiiV45DisplayScore,
} from './cii-v4-5-display.util';
import { S3Service } from '../common/s3.service';
import { FacultyUniversityScopeService } from '../faculty-university-scope/faculty-university-scope.service';
import { AttendanceLog } from '../engagement/entities/attendance-log.entity';
import { Participation } from '../engagement/entities/participant.entity';
import { Opportunity } from '../opportunities/entities/opportunity.entity';
import { User } from '../users/entities/user.entity';
import { Optional } from '@nestjs/common';
import { ReportRemindersService } from '../report-reminders/report-reminders.service';
import { describeReportDeadline } from '../report-reminders/report-reminder.util';
import { karachiToday } from '../followups/followup.util';
import { MailService } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  REPORT_PACKAGE_LOCKED_MESSAGE,
  isReportPackageReleased,
} from './report-package-release.util';
import {
  attendanceLogCountsTowardHours,
  hoursFromAttendanceLog,
  requiredHoursPerStudentFromOpportunity,
  resolveReportFlashEvidence,
  resolveReportDisplayHours,
} from './community-award.util';
import {
  isPrivateCandidateOpportunity,
  reviewRouteForOpportunity,
} from '../opportunities/private-candidate.util';
import { trackingOrganizationName } from './tracking-org-name.util';
import { isReportPartnerStepSatisfied } from './report-partner-approval.util';
import { assertPacketReadyForAnalysis } from './impact-package-packet.util';
import {
  activeSupplementalEvidence,
  parseSupplementalEvidence,
  SupplementalEvidenceItem,
} from './supplemental-evidence.util';
import {
  assertStudentReportUploadMeta,
  studentReportPresignExpiresInSeconds,
} from '../common/student-report-file-upload';
import { groupSiblingSeats } from '../engagement/team-lead-canonical.util';
import { isCarriedOverCiiRecord } from './cii-r3-format-migration.util';

/** List-card CII fields only — never mutates scores or lock state. */
export function mapFacultyListCii(report: {
  ciiV45?: unknown;
  ciiV45Lock?: {
    locked?: unknown;
    adminApprovedScore?: unknown;
    badgeStatus?: unknown;
  } | null;
}): {
  cii_analyser_run: boolean;
  cii_provisional: number | null;
  cii_locked: boolean;
  cii_level_name: string | null;
  cii_numeric_level: number | null;
  cii_badge_status?: string;
} {
  const score = pickCiiV45DisplayScore(report.ciiV45, report.ciiV45Lock);
  const ciiFinal = score == null ? null : Math.round(score * 10) / 10;
  const lockedRaw = report.ciiV45Lock?.locked;
  const locked = lockedRaw === true || lockedRaw === 'true';
  const badge =
    ciiFinal != null || locked
      ? pickCiiV45DisplayBadge(report.ciiV45, report.ciiV45Lock)
      : null;
  const stored =
    report.ciiV45 &&
    typeof report.ciiV45 === 'object' &&
    !Array.isArray(report.ciiV45)
      ? (report.ciiV45 as { aiReportScore?: unknown })
      : undefined;
  return {
    cii_analyser_run: ciiFinal != null || stored?.aiReportScore != null,
    cii_provisional: ciiFinal,
    cii_locked: locked,
    cii_level_name: badge?.name ?? null,
    cii_numeric_level: badge?.level ?? null,
    ...(typeof report.ciiV45Lock?.badgeStatus === 'string'
      ? { cii_badge_status: report.ciiV45Lock.badgeStatus }
      : {}),
  };
}

function lockedAdminEvidenceCriteria(locked: CiiV45Result | null): {
  assessorId: string;
  assessedAt: string;
  criteria: Array<{
    criterion: string;
    anchor: Exclude<CiiV45Anchor, 'P'>;
    reasoningSummary: string;
    evidenceIds?: string[];
  }>;
} | null {
  if (!locked) return null;
  const assessed = locked.adminEvidenceAssessment;
  if (
    assessed?.status === 'ASSESSED' &&
    Array.isArray(assessed.criteria) &&
    assessed.criteria.length === CII_V45_EVIDENCE_DIMENSION.criteria.length &&
    assessed.criteria.every(
      (c) =>
        c && String(c.anchor) !== 'P' && typeof c.reasoningSummary === 'string',
    )
  ) {
    return {
      assessorId: assessed.assessorId || 'locked-admin',
      assessedAt: assessed.assessedAt || new Date().toISOString(),
      criteria: assessed.criteria.map((c) => ({
        criterion: c.criterion,
        anchor: c.anchor,
        reasoningSummary: c.reasoningSummary,
        evidenceIds: c.evidenceIds,
      })),
    };
  }
  const dim7 = locked.sectionScores?.find((s) => s.dimension === '7');
  const rows = dim7?.criterionScores ?? [];
  if (
    rows.length !== CII_V45_EVIDENCE_DIMENSION.criteria.length ||
    rows.some((c) => !c || c.anchor === 'P')
  ) {
    return null;
  }
  return {
    assessorId: 'locked-admin',
    assessedAt: new Date().toISOString(),
    criteria: rows.map((c) => ({
      criterion: c.criterion,
      anchor: c.anchor as Exclude<CiiV45Anchor, 'P'>,
      reasoningSummary:
        c.reasoningSummary?.trim() || 'Locked Admin evidence assessment.',
      evidenceIds: c.evidenceIds,
    })),
  };
}

function pickListNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/,/g, '').trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function pickListString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** Assigned seats faculty can monitor (not pending join, not rejected). */
const TRACKING_SEAT_STATUSES = [
  'accepted',
  'approved',
  'verified',
  'paid',
  'pending_ciel_approval',
  'pending_faculty_approval',
  'pending_payment_approval',
  'finalized',
] as const;

function isPrivateStudentPathway(opp: Opportunity | null | undefined): boolean {
  const ctx: unknown = opp?.executing_context;
  if (!ctx || typeof ctx !== 'object') return false;
  return (
    String(
      ((ctx as { student_pathway?: unknown }).student_pathway || '') as {
        toString(): string;
      },
    )
      .trim()
      .toLowerCase() === 'private'
  );
}

function isRejectedOpportunity(opp: Opportunity): boolean {
  const status = String(opp.status || '')
    .trim()
    .toLowerCase();
  const stage = String(opp.workflowStage || '')
    .trim()
    .toLowerCase();
  return status === 'rejected' || stage === 'rejected';
}

function latestActivityIso(
  values: Array<Date | string | null | undefined>,
): string | undefined {
  let max = 0;
  for (const value of values) {
    if (!value) continue;
    const ms =
      value instanceof Date ? value.getTime() : Date.parse(String(value));
    if (Number.isFinite(ms) && ms > max) max = ms;
  }
  return max > 0 ? new Date(max).toISOString() : undefined;
}

export function mapFacultyListPackage(
  report: StudentReport,
  /** null/undefined = no live attendance-log data for this project (fall back to the stored
   * blob); a number (including 0, e.g. every logged session was rejected) is the real live
   * total and must win outright — it must never be conflated with "no live data yet". */
  liveHours: number | null = null,
): {
  university: string | null;
  faculty_name: string | null;
  story: string | null;
  evidence_count: number;
  participation_type: string;
  member_hours: Array<{ name: string; hours: number; required: number }>;
  required_hours: number;
} {
  const s1 = report.section1 as StudentReport['section1'] | null;
  const s2 = report.section2 as StudentReport['section2'] | null;
  const lead = s1?.team_lead;
  const members = Array.isArray(s1?.team_members) ? s1.team_members : [];
  const required = requiredHoursPerStudentFromOpportunity(report.opportunity);
  // Live non-rejected project logs are the source of truth when present (team, not lead-only
  // blob) — including a genuine live total of 0 (e.g. every session was rejected), which must
  // not fall back to a stale stored value. Only the absence of live data (null) falls back.
  const flashHours =
    liveHours != null ? liveHours : resolveReportDisplayHours(report.section1);
  const memberHours = [
    lead
      ? {
          name: pickListString(lead.name, report.student?.name) || 'Student',
          hours:
            pickListNumber(lead.hours) || (members.length ? 0 : flashHours),
          required,
        }
      : {
          name: report.student?.name || 'Student',
          hours: flashHours,
          required,
        },
    ...members.map((member) => ({
      name: pickListString(member.name) || 'Member',
      hours: pickListNumber(member.hours),
      required,
    })),
  ];
  const supervision =
    report.opportunity?.supervision &&
    typeof report.opportunity.supervision === 'object'
      ? (report.opportunity.supervision as Record<string, unknown>)
      : {};
  return {
    university:
      pickListString(
        lead?.university,
        report.student?.university,
        report.student?.institution,
      ) || null,
    faculty_name:
      pickListString(
        (s1 as { faculty_supervisor_name?: string } | null)
          ?.faculty_supervisor_name,
        report.faculty?.name,
        supervision.supervisor_name,
        supervision.supervisorName,
      ) || null,
    story: pickListString(s2?.summary_text, s2?.problem_statement) || null,
    evidence_count: resolveReportFlashEvidence(report),
    participation_type: s1?.participation_type || 'individual',
    member_hours: memberHours,
    required_hours: required,
  };
}

/** A record carried over from an earlier approval holds no AI marks to review or re-approve. */
const CARRIED_OVER_MESSAGE =
  'This score was carried over from an earlier approval; the analyser was not run on it. Re-run the analysis to review marks or approve a new score.';

@Injectable()
export class FacultyReportsService {
  private readonly logger = new Logger(FacultyReportsService.name);
  constructor(
    @InjectRepository(StudentReport)
    private studentReportsRepository: Repository<StudentReport>,
    private readonly studentReportsService: StudentReportsService,
    private readonly facultyService: FacultyService,
    private readonly aiService: AiService,
    private readonly facultyUniversityScopeService: FacultyUniversityScopeService,
    @InjectRepository(AttendanceLog)
    private readonly attendanceLogsRepository: Repository<AttendanceLog>,
    private readonly mailService: MailService,
    private readonly notificationsService: NotificationsService,
    @InjectRepository(Participation)
    private readonly participationRepository: Repository<Participation>,
    @InjectRepository(Opportunity)
    private readonly opportunitiesRepository: Repository<Opportunity>,
    private readonly s3Service: S3Service,
    /** Reminder log for the tracking "communication bar"; optional so older wiring keeps working. */
    @Optional() private readonly reportReminders?: ReportRemindersService,
  ) {}

  private normalizeFacultyEmail(facultyEmail: string): string {
    return (facultyEmail || '').trim().toLowerCase();
  }

  /**
   * Align report visibility with faculty dashboard / approvals scope:
   * UUID assignment, scoped opportunities, supervision emails, applications, participations.
   */
  private applyFacultyAccessFilter(
    qb: WhereExpressionBuilder,
    facultyId: string,
    facultyEmail: string,
    scopedOpportunityIds: string[],
  ) {
    const fe = this.normalizeFacultyEmail(facultyEmail);

    qb.where('report.facultyId = :facultyId', { facultyId }).orWhere(
      'opportunity.facultyId = :facultyId',
      { facultyId },
    );

    if (scopedOpportunityIds.length > 0) {
      qb.orWhere('report."opportunityId"::text IN (:...scopedOppIds)', {
        scopedOppIds: scopedOpportunityIds,
      }).orWhere(
        `TRIM(COALESCE(report.project_id, '')) IN (:...scopedOppIds)`,
        {
          scopedOppIds: scopedOpportunityIds,
        },
      );
    }

    if (!fe) {
      return;
    }

    qb.orWhere(
      `LOWER(TRIM(COALESCE(report.section1->>'faculty_supervisor_email', ''))) = :fe`,
      { fe },
    )
      .orWhere(
        `LOWER(TRIM(COALESCE(opportunity.supervision->>'contact', ''))) = :fe`,
        { fe },
      )
      .orWhere(
        `LOWER(TRIM(COALESCE(opportunity.supervision->>'official_email', ''))) = :fe`,
        { fe },
      )
      .orWhere(
        `LOWER(TRIM(COALESCE(opportunity.partner_organization->>'official_email', ''))) = :fe`,
        { fe },
      )
      .orWhere(
        `EXISTS (
                    SELECT 1 FROM participations p
                    WHERE (
                        p.project_id::text = report."opportunityId"::text
                        OR p.project_id::text = TRIM(COALESCE(report.project_id, ''))
                    )
                    AND (
                        LOWER(TRIM(COALESCE(p."facultySupervisorEmail", ''))) = :fe
                        OR LOWER(TRIM(COALESCE(p."primaryFacultyEmail", ''))) = :fe
                        OR LOWER(TRIM(COALESCE(p."secondaryFacultyEmail", ''))) = :fe
                    )
                )`,
        { fe },
      )
      .orWhere(
        `EXISTS (
                    SELECT 1 FROM opportunity_applications app
                    WHERE app.opportunity_id::text = report."opportunityId"::text
                    AND app.withdrawn_at IS NULL
                    AND (
                        LOWER(TRIM(COALESCE(app.primary_faculty_email, ''))) = :fe
                        OR LOWER(TRIM(COALESCE(app.secondary_faculty_email, ''))) = :fe
                    )
                )`,
        { fe },
      );
  }

  private baseReportQuery(): SelectQueryBuilder<StudentReport> {
    return this.studentReportsRepository
      .createQueryBuilder('report')
      .leftJoinAndSelect('report.student', 'student')
      .leftJoinAndSelect('report.faculty', 'faculty')
      .leftJoinAndSelect('report.opportunity', 'opportunity')
      .leftJoinAndSelect('opportunity.organization', 'organization');
  }

  /**
   * Faculty ↔ University delegation reaches a report THROUGH the university, so it carries the
   * university's own restriction: on a listing the university does not own, only its students'
   * reports (or a team with one of its students) — never other universities' students who share
   * the listing. Reports the faculty supervises in person are never filtered.
   */
  private async delegationFilter(
    facultyId: string,
    facultyEmail: string,
  ): Promise<{
    isPersonalReport: (r: StudentReport) => boolean;
    isPersonalProject: (projectId: string) => boolean;
    access: Awaited<
      ReturnType<FacultyUniversityScopeService['universityReportAccess']>
    > | null;
  }> {
    const none = {
      isPersonalReport: () => true,
      isPersonalProject: () => true,
      access: null,
    };
    const orgId =
      await this.facultyUniversityScopeService.getDelegatedOrganizationId(
        facultyId,
      );
    if (!orgId) return none;
    const personal = new Set(
      await this.facultyService.getPersonalOpportunityIds(
        facultyId,
        facultyEmail,
      ),
    );
    const fe = this.normalizeFacultyEmail(facultyEmail);
    const isPersonalProject = (projectId: string) => personal.has(projectId);
    const isPersonalReport = (r: StudentReport) => {
      const key = String(r.opportunityId || r.project_id || '').trim();
      const rawSupervisor = (
        r.section1 as { faculty_supervisor_email?: unknown } | null
      )?.faculty_supervisor_email;
      const supervisor =
        typeof rawSupervisor === 'string'
          ? rawSupervisor.trim().toLowerCase()
          : '';
      return (
        r.facultyId === facultyId ||
        (!!key && personal.has(key)) ||
        (!!fe && supervisor === fe)
      );
    };
    const access =
      await this.facultyUniversityScopeService.universityReportAccess(orgId);
    return { isPersonalReport, isPersonalProject, access };
  }

  private async restrictDelegatedReports<T extends StudentReport>(
    rows: T[],
    facultyId: string,
    facultyEmail: string,
  ): Promise<T[]> {
    if (!rows.length) return rows;
    const { isPersonalReport, access } = await this.delegationFilter(
      facultyId,
      facultyEmail,
    );
    if (!access) return rows;
    const delegatedOnly = rows.filter((r) => !isPersonalReport(r));
    if (!delegatedOnly.length) return rows;
    const kept = new Set(
      (await access.restrictTo(delegatedOnly)).map((r) => r.id),
    );
    return rows.filter((r) => isPersonalReport(r) || kept.has(r.id));
  }

  async listAssignedReports(facultyId: string, facultyEmail: string) {
    const scopedOpportunityIds =
      await this.facultyService.getScopedOpportunityIds(
        facultyId,
        facultyEmail,
      );

    const reports = await this.baseReportQuery()
      .where(
        new Brackets((qb) =>
          this.applyFacultyAccessFilter(
            qb,
            facultyId,
            facultyEmail,
            scopedOpportunityIds,
          ),
        ),
      )
      // Faculty is the first *report* approver after submit for university-supervised
      // work. Private-candidate rows are excluded below; they stay on the fee gateway
      // until CIEL PK. Leftover university payment_pending rows are reviewable here
      // while the university fee is paused (Dr Moeed).
      .andWhere("report.status NOT IN ('draft', 'continue')")
      .andWhere(
        `COALESCE(opportunity.faculty_verification_status, '') <> 'not_required'`,
      )
      .andWhere(
        `COALESCE(opportunity.executing_context->>'student_pathway', '') <> 'private'`,
      )
      .orderBy('report.submission_date', 'DESC')
      .getMany();

    return this.restrictDelegatedReports(reports, facultyId, facultyEmail);
  }

  /**
   * Reports still being written by students in this faculty's scope: progress only (no answers,
   * no scores). Opening a report stays blocked until submit (see findOne's 'not yet submitted').
   */
  async listDraftProgress(facultyId: string, facultyEmail: string) {
    const scopedOpportunityIds =
      await this.facultyService.getScopedOpportunityIds(
        facultyId,
        facultyEmail,
      );
    const reports = await this.baseReportQuery()
      .where(
        new Brackets((qb) =>
          this.applyFacultyAccessFilter(
            qb,
            facultyId,
            facultyEmail,
            scopedOpportunityIds,
          ),
        ),
      )
      .andWhere("report.status IN ('draft', 'continue')")
      .andWhere('report.reportSubmittedAt IS NULL')
      .andWhere(
        `COALESCE(opportunity.executing_context->>'student_pathway', '') <> 'private'`,
      )
      .orderBy('report.updatedAt', 'DESC')
      .getMany()
      .then((rows) =>
        this.restrictDelegatedReports(rows, facultyId, facultyEmail),
      );
    return {
      success: true,
      data: reports.map((r) => ({
        id: r.id,
        student_name: r.student?.name || 'Unknown',
        project_title: r.opportunity?.title || r.project_id,
        project_id: r.opportunityId || r.project_id || null,
        organization_name: trackingOrganizationName(r.opportunity),
        status: r.status,
        hours: resolveReportDisplayHours(r.section1),
        updated_at: r.updatedAt,
        draft_locked: true,
        ...computeReportProgress(r),
      })),
    };
  }

  /**
   * Assigned students on this faculty's opportunities: live hours + report progress.
   * Source of truth for Community Service Projects monitoring — not submitted-reports-only.
   * Never returns student phone numbers.
   */
  async listProjectTracking(facultyId: string, facultyEmail: string) {
    const scopedOpportunityIds =
      await this.facultyService.getScopedOpportunityIds(
        facultyId,
        facultyEmail,
      );
    if (scopedOpportunityIds.length === 0) {
      return { success: true, data: [] as Record<string, unknown>[] };
    }

    const delegation = await this.delegationFilter(facultyId, facultyEmail);
    // Private / Independent Candidate listings stay off this list unless CIEL PK or the student
    // named this faculty on the listing itself (then they supervise it like any other project).
    const facultyEmailKey = String(facultyEmail || '')
      .trim()
      .toLowerCase();
    const namesThisFaculty = (opp: Opportunity): boolean => {
      if (opp.facultyId && String(opp.facultyId) === String(facultyId)) {
        return true;
      }
      const contact = (opp.supervision as { contact?: unknown } | null)
        ?.contact;
      return (
        !!facultyEmailKey &&
        typeof contact === 'string' &&
        contact.trim().toLowerCase() === facultyEmailKey
      );
    };
    return this.listProjectTrackingForOpportunities(scopedOpportunityIds, {
      restrictReports: (rows) =>
        this.restrictDelegatedReports(rows, facultyId, facultyEmail),
      // Seats on a delegated-only listing: the university's own students only (same rule as reports).
      keepSeat: delegation.access
        ? (seat) =>
            delegation.isPersonalProject(seat.projectId) ||
            delegation.access!.institutionalOpportunityIds.has(
              seat.projectId,
            ) ||
            (!!seat.studentId &&
              delegation.access!.studentIds.has(seat.studentId))
        : undefined,
      keepOpportunity: (opp) =>
        !isPrivateStudentPathway(opp) || namesThisFaculty(opp),
    });
  }

  /**
   * Live tracking rows (assigned students, live hours, report progress, reminder state) for a set
   * of opportunities. Faculty, partner / NGO / university and CIEL PK admin all read the same rows,
   * each passing only the ids its own scope allows plus any extra row filters.
   */
  async listProjectTrackingForOpportunities(
    opportunityIds: string[],
    opts: {
      /** Drop reports the caller may not see (e.g. a university's delegation rule). */
      restrictReports?: (rows: StudentReport[]) => Promise<StudentReport[]>;
      /** Drop seats the caller may not see. */
      keepSeat?: (seat: Participation) => boolean;
      /** Defaults to hiding Private / Independent Candidate listings. */
      keepOpportunity?: (opp: Opportunity) => boolean;
    } = {},
  ) {
    const scopedOpportunityIds = [
      ...new Set(opportunityIds.filter((id) => typeof id === 'string' && id)),
    ];
    if (scopedOpportunityIds.length === 0) {
      return { success: true, data: [] as Record<string, unknown>[] };
    }

    const [opportunities, participantsAll, reportsAll, logs] =
      await Promise.all([
        this.opportunitiesRepository.find({
          where: { id: In(scopedOpportunityIds) },
          relations: ['organization'],
        }),
        this.participationRepository.find({
          where: {
            projectId: In(scopedOpportunityIds),
            status: In([...TRACKING_SEAT_STATUSES]),
          },
          relations: ['student'],
        }),
        this.baseReportQuery()
          .where('report."opportunityId"::text IN (:...scopedOppIds)', {
            scopedOppIds: scopedOpportunityIds,
          })
          .orWhere(
            `TRIM(COALESCE(report.project_id, '')) IN (:...scopedOppIds)`,
            {
              scopedOppIds: scopedOpportunityIds,
            },
          )
          .orderBy('report.updatedAt', 'DESC')
          .getMany(),
        this.attendanceLogsRepository.find({
          where: { projectId: In(scopedOpportunityIds) },
        }),
      ]);

    const reports = opts.restrictReports
      ? await opts.restrictReports(reportsAll)
      : reportsAll;
    const participants = opts.keepSeat
      ? participantsAll.filter(opts.keepSeat)
      : participantsAll;

    const keepOpportunity =
      opts.keepOpportunity ??
      ((opp: Opportunity) => !isPrivateStudentPathway(opp));
    const oppById = new Map(
      opportunities
        .filter((opp) => !isRejectedOpportunity(opp) && keepOpportunity(opp))
        .map((opp) => [opp.id, opp]),
    );
    const allowedIds = new Set(oppById.keys());

    const logsByParticipant = new Map<string, AttendanceLog[]>();
    const logsByProject = new Map<string, AttendanceLog[]>();
    for (const log of logs) {
      if (!allowedIds.has(log.projectId)) continue;
      const byP = logsByParticipant.get(log.participantId) ?? [];
      byP.push(log);
      logsByParticipant.set(log.participantId, byP);
      const byProj = logsByProject.get(log.projectId) ?? [];
      byProj.push(log);
      logsByProject.set(log.projectId, byProj);
    }

    const reportsForProject = (projectId: string) =>
      reports.filter((r) => {
        const key = String(r.opportunityId || r.project_id || '').trim();
        return key === projectId && allowedIds.has(projectId);
      });

    const matchReport = (
      projectId: string,
      studentId: string,
      email: string,
    ): StudentReport | undefined => {
      const pool = reportsForProject(projectId);
      const sid = studentId.trim();
      const em = email.trim().toLowerCase();
      return (
        pool.find(
          (r) => sid && String(r.studentId || r.student?.id || '') === sid,
        ) ||
        pool.find(
          (r) =>
            em &&
            String(r.student?.email || '')
              .trim()
              .toLowerCase() === em,
        )
      );
    };

    const usedReportIds = new Set<string>();
    const data: Record<string, unknown>[] = [];

    // One tracking row per person per project: a student's duplicate seats are folded into the
    // canonical seat and their logs merged, so hours never show split across ghost rows.
    const seatGroups = groupSiblingSeats(participants);
    for (const seat of participants) {
      const opp = oppById.get(seat.projectId);
      if (!opp) continue;
      const group = seatGroups.get(seat.id);
      if (group && group.siblings.length > 1 && group.canonical.id !== seat.id)
        continue;
      const email = pickListString(seat.student?.email, seat.email);
      const report = matchReport(
        seat.projectId,
        String(seat.studentId || seat.student?.id || ''),
        email,
      );
      if (report?.id) usedReportIds.add(report.id);
      const seatLogs = Array.from(
        new Map(
          (group?.siblings ?? [seat])
            .flatMap((sib) => logsByParticipant.get(sib.id) ?? [])
            .map((l) => [l.id, l] as const),
        ).values(),
      );
      const liveHours = this.loggedHoursForProject(seatLogs);
      const required = requiredHoursPerStudentFromOpportunity(opp);
      const progress = report ? computeReportProgress(report) : null;
      const submitted = progress?.is_submitted === true;
      const hoursPct =
        required > 0
          ? Math.min(100, Math.round((liveHours / required) * 100))
          : 0;
      const lastActivity = latestActivityIso([
        ...seatLogs.map((l) => l.updatedAt),
        ...seatLogs.map((l) => l.createdAt),
        ...seatLogs.map((l) => l.dateOfEngagement),
        report?.updatedAt,
        report?.reportSubmittedAt,
        seat.updatedAt,
        seat.createdAt,
      ]);
      data.push({
        id: report?.id || `track:${seat.id}`,
        participation_id: seat.id,
        report_id: report?.id || null,
        student_name:
          pickListString(seat.student?.name, seat.fullName) || 'Student',
        student_email: email && email.includes('@') ? email : null,
        project_title: opp.title || 'Project',
        project_id: seat.projectId,
        organization_name: trackingOrganizationName(opp),
        hours: Math.round(liveHours * 10) / 10,
        required_hours: required,
        hours_progress_pct: hoursPct,
        progress_pct: submitted
          ? 100
          : progress
            ? progress.progress_pct
            : hoursPct,
        sections_complete: progress?.sections_complete,
        sections_total: progress?.sections_total ?? 10,
        status: report?.status || 'assigned',
        faculty_status: report?.faculty_status || null,
        submission_date: report?.submission_date || null,
        report_submitted_at: report?.reportSubmittedAt || null,
        updated_at: lastActivity || report?.updatedAt || seat.updatedAt,
        last_activity_at: lastActivity || null,
        draft_locked: !submitted,
        // Labels the faculty project card "Team". Same key as FacultyService's team bucket: a team
        // seat without a teamId is grouped by the application it joined through.
        team_id:
          seat.teamId ||
          (seat.participationMode === 'team' && seat.applicationId
            ? `app:${seat.applicationId}`
            : null),
        is_team_lead: seat.isTeamLead === true,
        participation_type:
          seat.participationMode || (seat.teamId ? 'team' : 'individual'),
        member_hours: [
          {
            name:
              pickListString(seat.student?.name, seat.fullName) || 'Student',
            hours: Math.round(liveHours * 10) / 10,
            required,
          },
        ],
      });
    }

    for (const report of reports) {
      if (usedReportIds.has(report.id)) continue;
      const projectId = String(
        report.opportunityId || report.project_id || '',
      ).trim();
      const opp = oppById.get(projectId);
      if (!opp) continue;
      const projectLogs = logsByProject.get(projectId) ?? [];
      const liveHours = projectLogs.length
        ? this.loggedHoursForProject(projectLogs)
        : resolveReportDisplayHours(report.section1);
      const required = requiredHoursPerStudentFromOpportunity(opp);
      const progress = computeReportProgress(report);
      const email = pickListString(report.student?.email);
      data.push({
        id: report.id,
        participation_id: null,
        report_id: report.id,
        student_name: report.student?.name || 'Unknown',
        student_email: email && email.includes('@') ? email : null,
        project_title: opp.title || report.project_id,
        project_id: projectId || null,
        organization_name: trackingOrganizationName(opp),
        hours: Math.round(liveHours * 10) / 10,
        required_hours: required,
        hours_progress_pct:
          required > 0
            ? Math.min(100, Math.round((liveHours / required) * 100))
            : 0,
        ...progress,
        status: report.status,
        faculty_status: report.faculty_status,
        submission_date: report.submission_date,
        report_submitted_at: report.reportSubmittedAt,
        updated_at: report.updatedAt,
        last_activity_at:
          latestActivityIso([report.updatedAt, report.reportSubmittedAt]) ||
          null,
        draft_locked: !progress.is_submitted,
        member_hours: [
          {
            name: report.student?.name || 'Student',
            hours: Math.round(liveHours * 10) / 10,
            required,
          },
        ],
      });
    }

    // A live student-created listing shows up as soon as CIEL PK approves it, before the student
    // has a seat or has started the report (0% progress until they do).
    const coveredProjects = new Set(
      data.map((row) =>
        typeof row.project_id === 'string' ? row.project_id : '',
      ),
    );
    const awaitingStart = [...oppById.values()].filter(
      (opp) =>
        opp.isStudentCreated === true &&
        opp.admin_approved === true &&
        !coveredProjects.has(opp.id),
    );
    if (awaitingStart.length) {
      const creators = await this.loadTrackingCreators(awaitingStart);
      for (const opp of awaitingStart) {
        const creator = opp.creatorId ? creators.get(opp.creatorId) : undefined;
        const projectLogs = logsByProject.get(opp.id) ?? [];
        const liveHours = this.loggedHoursForProject(projectLogs);
        const required = requiredHoursPerStudentFromOpportunity(opp);
        const hoursPct =
          required > 0
            ? Math.min(100, Math.round((liveHours / required) * 100))
            : 0;
        const lastActivity = latestActivityIso([
          ...projectLogs.map((l) => l.updatedAt),
          opp.updatedAt,
          opp.createdAt,
        ]);
        const name = creator?.name || 'Student';
        const email = creator?.email || '';
        data.push({
          id: `live:${opp.id}`,
          participation_id: null,
          report_id: null,
          student_name: name,
          student_email: email.includes('@') ? email : null,
          project_title: opp.title || 'Project',
          project_id: opp.id,
          organization_name: trackingOrganizationName(opp),
          hours: Math.round(liveHours * 10) / 10,
          required_hours: required,
          hours_progress_pct: hoursPct,
          progress_pct: hoursPct,
          sections_complete: 0,
          sections_total: 10,
          status: 'assigned',
          faculty_status: null,
          submission_date: null,
          report_submitted_at: null,
          updated_at: lastActivity || null,
          last_activity_at: lastActivity || null,
          draft_locked: true,
          team_id: null,
          is_team_lead: true,
          participation_type: 'individual',
          member_hours: [
            { name, hours: Math.round(liveHours * 10) / 10, required },
          ],
        });
      }
    }

    // Communication bar: where each project stands against its reporting deadline and the last
    // "Complete your report ASAP" reminder each student received (nightly job or Remind now).
    const today = karachiToday();
    const reminderSummary = this.reportReminders
      ? await this.reportReminders.summaryByOpportunity([...allowedIds])
      : new Map<string, never>();
    for (const row of data) {
      const projectId =
        typeof row.project_id === 'string' ? row.project_id : '';
      const deadline = describeReportDeadline(
        oppById.get(projectId)?.timeline,
        today,
      );
      row.project_end_date = deadline.end_date;
      row.reporting_close_date = deadline.reporting_close_date;
      row.days_left_to_report = deadline.days_left_to_report;
      row.deadline_phase = deadline.phase;
      const email =
        typeof row.student_email === 'string' ? row.student_email : '';
      const summary = reminderSummary.get(
        ReportRemindersService.key(projectId, email),
      );
      row.last_reminder_at = summary?.last_reminder_at ?? null;
      row.last_reminder_channel = summary?.last_reminder_channel ?? null;
      row.reminders_sent = summary?.reminders_sent ?? 0;
    }

    data.sort((a, b) => {
      const ta =
        Date.parse(
          String(
            (a.last_activity_at || a.updated_at || '') as {
              toString(): string;
            },
          ),
        ) || 0;
      const tb =
        Date.parse(
          String(
            (b.last_activity_at || b.updated_at || '') as {
              toString(): string;
            },
          ),
        ) || 0;
      return tb - ta;
    });

    return { success: true, data };
  }

  /** Creator name / email for tracking rows of listings nobody has started yet. Best-effort. */
  private async loadTrackingCreators(
    opportunities: Opportunity[],
  ): Promise<Map<string, { name?: string | null; email?: string | null }>> {
    const ids = [
      ...new Set(opportunities.map((o) => o.creatorId).filter(Boolean)),
    ];
    const byId = new Map<
      string,
      { name?: string | null; email?: string | null }
    >();
    if (!ids.length) return byId;
    try {
      const users = await this.opportunitiesRepository.manager
        .getRepository(User)
        .find({ where: { id: In(ids) }, select: ['id', 'name', 'email'] });
      for (const u of users) byId.set(u.id, { name: u.name, email: u.email });
    } catch (error) {
      this.logger.warn(
        `Tracking creators lookup failed: ${(error as Error).message}`,
      );
    }
    return byId;
  }

  /** Every CIEL-approved, not rejected listing (newest first) — the national tracking scope. */
  async listApprovedTrackingOpportunityIds(limit = 400): Promise<string[]> {
    const rows = await this.opportunitiesRepository.find({
      where: { admin_approved: true },
      select: ['id', 'status', 'workflowStage', 'updatedAt'],
      order: { updatedAt: 'DESC' },
      take: Math.max(1, Math.min(limit, 1000)),
    });
    return rows.filter((opp) => !isRejectedOpportunity(opp)).map((o) => o.id);
  }

  /** Same submit bar: rejected sessions do not count; pending sessions do. Clock fallback matches student wizard. */
  private loggedHoursForProject(
    logs: Pick<AttendanceLog, 'approvalStatus' | 'sessionHours'>[],
  ): number {
    return logs.reduce((sum, log) => {
      const raw = log as unknown as Record<string, unknown>;
      if (!attendanceLogCountsTowardHours(raw)) return sum;
      return sum + hoursFromAttendanceLog(raw);
    }, 0);
  }

  async findAll(facultyId: string, facultyEmail: string) {
    const reports = await this.listAssignedReports(facultyId, facultyEmail);
    const projectIds = [
      ...new Set(
        reports
          .map((r) => (r.opportunityId || r.project_id || '').trim())
          .filter(Boolean),
      ),
    ];
    const logs = projectIds.length
      ? await this.attendanceLogsRepository.find({
          where: { projectId: In(projectIds) },
        })
      : [];
    // null = no attendance logs exist yet for this project (fall back to the stored blob); a
    // number (including 0, e.g. every logged session was rejected) is the real live total.
    const hoursByProject = new Map<string, number | null>();
    for (const projectId of projectIds) {
      const projectLogs = logs.filter((log) => log.projectId === projectId);
      hoursByProject.set(
        projectId,
        projectLogs.length ? this.loggedHoursForProject(projectLogs) : null,
      );
    }

    return {
      success: true,
      data: reports.map((r) => {
        const liveHours =
          hoursByProject.get((r.opportunityId || r.project_id || '').trim()) ??
          null;
        return {
          id: r.id,
          public_id: r.publicId ?? null,
          student_name: r.student?.name || 'Unknown',
          student_email: r.student?.email || null,
          project_title: r.opportunity?.title || r.project_id,
          organization_name: trackingOrganizationName(r.opportunity) || null,
          status: r.status,
          faculty_status: r.faculty_status,
          private_candidate: isPrivateCandidateOpportunity(r.opportunity),
          review_route: reviewRouteForOpportunity(r.opportunity),
          project_id: r.opportunityId || r.project_id || null,
          hours:
            liveHours != null
              ? liveHours
              : resolveReportDisplayHours(r.section1),
          submission_date: r.submission_date,
          report_submitted_at: r.reportSubmittedAt,
          partner_approved_at: r.partnerApprovedAt,
          admin_approved_at: r.adminApprovedAt,
          updated_at: r.updatedAt,
          metrics: r.section1?.metrics,
          ...mapFacultyListCii(r),
          ...mapFacultyListPackage(r, liveHours),
        };
      }),
    };
  }

  async findOne(id: string, facultyId: string, facultyEmail: string) {
    const scopedOpportunityIds =
      await this.facultyService.getScopedOpportunityIds(
        facultyId,
        facultyEmail,
      );

    const report = await this.baseReportQuery()
      .where('report.id = :id', { id })
      .andWhere(
        new Brackets((qb) =>
          this.applyFacultyAccessFilter(
            qb,
            facultyId,
            facultyEmail,
            scopedOpportunityIds,
          ),
        ),
      )
      .andWhere("report.status NOT IN ('draft', 'continue')")
      .getOne();

    if (
      !report ||
      !(await this.restrictDelegatedReports([report], facultyId, facultyEmail))
        .length
    ) {
      throw new NotFoundException(
        'Report not found, not assigned to you, or not yet submitted',
      );
    }
    // Faculty, like every other stakeholder, opens the package only after CIEL PK Admin approval.
    if (!isReportPackageReleased(report)) {
      throw new ForbiddenException(REPORT_PACKAGE_LOCKED_MESSAGE);
    }

    return StudentReportsService.withholdAnalysisForFacultyUntilApproved(
      await this.studentReportsService.buildDetailResponse(report, undefined, {
        allProjectAttendance: true,
        evidenceViewer: 'faculty',
      }),
    );
  }

  /** Shared lookup for faculty-scoped mutations (decision actions, CII v2 analyse/approve). */
  private async findAssignedReportForAction(
    id: string,
    facultyId: string,
    facultyEmail: string,
  ): Promise<StudentReport> {
    const scopedOpportunityIds =
      await this.facultyService.getScopedOpportunityIds(
        facultyId,
        facultyEmail,
      );

    const report = await this.studentReportsRepository
      .createQueryBuilder('report')
      .leftJoinAndSelect('report.opportunity', 'opportunity')
      .leftJoinAndSelect('report.student', 'student')
      .where('report.id = :id', { id })
      .andWhere(
        new Brackets((qb) =>
          this.applyFacultyAccessFilter(
            qb,
            facultyId,
            facultyEmail,
            scopedOpportunityIds,
          ),
        ),
      )
      .andWhere("report.status NOT IN ('draft', 'continue')")
      .getOne();

    if (
      !report ||
      !(await this.restrictDelegatedReports([report], facultyId, facultyEmail))
        .length
    ) {
      throw new NotFoundException(
        'Report not found, not assigned to you, or not yet submitted',
      );
    }

    return report;
  }

  private assertFeeClearedForCii(report: StudentReport) {
    if (!isPrivateCandidateOpportunity(report.opportunity)) return;
    const reportStatus = String(report.status || '').toLowerCase();
    if (
      reportStatus === 'draft' ||
      reportStatus === 'payment_pending' ||
      reportStatus === 'pending_payment' ||
      reportStatus === 'payment_under_review'
    ) {
      throw new BadRequestException(
        'Reporting fee must be approved before CII analysis can run.',
      );
    }
  }

  /** CII analyser review record (Super Admin only; the column is `select: false`). */
  async getCiiReviewRecordForAdmin(id: string): Promise<CiiReviewRecord> {
    const row = await this.studentReportsRepository.findOne({
      where: { id },
      select: { id: true, ciiReviewRecord: true },
    });
    if (!row) {
      throw new NotFoundException('Report not found.');
    }
    return readCiiReviewRecord(row.ciiReviewRecord);
  }

  /**
   * One reviewer action on the review record: mark an evidence original inspected (or withdraw
   * it), record / resolve a material integrity concern, or save a 40-question bank package
   * answer. Advisory: no mark, CII or badge changes.
   * Closed once the CII is locked; concurrent edits are rejected on the record revision.
   */
  async updateCiiReviewRecordForAdmin(
    id: string,
    adminId: string,
    input: {
      action: 'inspect' | 'uninspect' | 'concern' | 'answer';
      fileKey?: string;
      fileName?: string;
      concernStatus?: CiiReviewConcernStatus;
      concernNote?: string;
      questionId?: string;
      answerStatus?: string;
      answerReason?: string;
      answerRefs?: string[];
      expectedRevision?: number;
    },
  ) {
    const row = await this.studentReportsRepository.findOne({
      where: { id },
      select: { id: true, ciiV45Lock: true, ciiReviewRecord: true },
    });
    if (!row) {
      throw new NotFoundException('Report not found.');
    }
    if ((row.ciiV45Lock as { locked?: unknown } | null)?.locked) {
      throw new BadRequestException(
        "This report's CII score is locked. The review record can no longer change.",
      );
    }
    const current = readCiiReviewRecord(row.ciiReviewRecord);
    if (
      input.expectedRevision != null &&
      input.expectedRevision !== current.revision
    ) {
      throw new ConflictException(
        'The review record was changed by someone else. Refresh and try again.',
      );
    }
    let next: CiiReviewRecord | null;
    try {
      next = applyCiiReviewAction(
        current,
        input.action === 'answer'
          ? {
              action: 'answer',
              questionId: input.questionId ?? '',
              answerStatus: input.answerStatus ?? '',
              answerReason: input.answerReason,
              answerRefs: input.answerRefs,
            }
          : input.action === 'concern'
            ? {
                action: 'concern',
                concernStatus: input.concernStatus ?? 'none',
                concernNote: input.concernNote,
              }
            : {
                action: input.action,
                fileKey: input.fileKey ?? '',
                fileName: input.fileName,
              },
        adminId,
        new Date().toISOString(),
      );
    } catch (error) {
      if (error instanceof CiiReviewRecordError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    if (!next) {
      return { success: true, data: current, unchanged: true };
    }
    const updated = await this.studentReportsRepository
      .createQueryBuilder()
      .update(StudentReport)
      .set({
        ciiReviewRecord: next,
      } as unknown as import('typeorm').QueryDeepPartialEntity<StudentReport>)
      .where('id = :id', { id: row.id })
      .andWhere(
        `("ciiV45Lock" IS NULL OR ("ciiV45Lock"->>'locked') IS DISTINCT FROM 'true')`,
      )
      .andWhere(`COALESCE(("ciiReviewRecord"->>'revision')::int, 0) = :rev`, {
        rev: current.revision,
      })
      .execute();
    if (!updated.affected) {
      throw new ConflictException(
        'The review record was changed by someone else, or the score was locked. Refresh and try again.',
      );
    }
    return { success: true, data: next };
  }

  /**
   * CIEL PK Admin CII analyse/approve — platform-wide.
   * Faculty login is read-only; Admin owns Analyzer + CII lock for every CS report
   * (private-candidate and regular faculty-linked routes).
   */
  private async findReportForAdminCii(id: string): Promise<StudentReport> {
    const report = await this.studentReportsRepository.findOne({
      where: { id },
      relations: ['opportunity', 'student'],
    });
    if (!report) {
      throw new NotFoundException('Report not found.');
    }
    this.assertFeeClearedForCii(report);
    // R3: the supplemental-evidence column is `select: false`; the Admin review path loads it
    // explicitly so it joins the inventory and the analysis fingerprint.
    report.adminSupplementalEvidence = await this.loadSupplementalEvidence(
      report.id,
    );
    return report;
  }

  private async loadSupplementalEvidence(
    reportId: string,
  ): Promise<Array<Record<string, unknown>> | null> {
    // `adminSupplementalEvidence` is a `select: false` column: it is only returned when selected
    // explicitly, which is what keeps it out of every other report read.
    const row = await this.studentReportsRepository.findOne({
      where: { id: reportId },
      select: { id: true, adminSupplementalEvidence: true },
    });
    return row?.adminSupplementalEvidence ?? null;
  }

  private async assertSupplementalEditable(reportId: string) {
    const report = await this.studentReportsRepository.findOne({
      where: { id: reportId },
      select: { id: true, ciiV45Lock: true, ciiV45: true },
    });
    if (!report) throw new NotFoundException('Report not found.');
    if (report.ciiV45Lock?.locked) {
      throw new BadRequestException(
        "This report's CII score is locked. Re-run the analysis to reopen it before changing supplemental evidence.",
      );
    }
    return report;
  }

  /** R3: the Admin's labelled supplemental files for a report (active ones only). */
  async listSupplementalEvidenceForAdmin(id: string) {
    const report = await this.studentReportsRepository.findOne({
      where: { id },
      select: { id: true },
    });
    if (!report) throw new NotFoundException('Report not found.');
    const items = activeSupplementalEvidence(
      await this.loadSupplementalEvidence(id),
    );
    return { success: true, data: items };
  }

  /** R3: a short-lived upload URL for one supplemental file (same type and size rules as student uploads). */
  async presignSupplementalEvidenceForAdmin(
    id: string,
    meta: { filename: string; contentType: string; size?: number },
  ) {
    await this.assertSupplementalEditable(id);
    const checked = assertStudentReportUploadMeta(meta);
    const presigned = await this.s3Service.presignPutObject({
      folder: `admin-report-supplemental/${id}`,
      originalName: checked.filename,
      contentType: checked.contentType,
      contentLength: checked.size,
      expiresInSeconds: studentReportPresignExpiresInSeconds(checked.size),
    });
    return { success: true, data: presigned };
  }

  /**
   * R3: registers an uploaded file as labelled supplemental evidence. It joins the evidence inventory
   * and the analysis fingerprint, so an existing analysis becomes stale and must be re-run before the
   * score can be approved. Marks are never changed by adding a file.
   */
  async addSupplementalEvidenceForAdmin(
    id: string,
    adminId: string,
    input: {
      url: string;
      name: string;
      label: string;
      section?: string;
      visibility?: 'public' | 'restricted' | 'private';
      caption?: string;
    },
  ) {
    const report = await this.assertSupplementalEditable(id);
    let key: string | null = null;
    try {
      key = this.s3Service.keyFromPublicUrl(input.url);
    } catch {
      key = null; // malformed percent-encoding
    }
    if (
      !key ||
      key.includes('..') ||
      !key.startsWith(`admin-report-supplemental/${id}/`)
    ) {
      throw new BadRequestException(
        'The file must be uploaded through the supplemental-evidence upload for this report.',
      );
    }
    const rawEvidence = await this.loadSupplementalEvidence(id);
    const rawLength = Array.isArray(rawEvidence) ? rawEvidence.length : 0;
    const existing = parseSupplementalEvidence(rawEvidence);
    if (existing.filter((i) => !i.removedAt).length >= 50) {
      throw new BadRequestException(
        'A report can carry at most 50 supplemental files.',
      );
    }
    if (existing.some((i) => !i.removedAt && i.url === input.url)) {
      throw new BadRequestException('That file is already attached.');
    }
    const item: SupplementalEvidenceItem = {
      id: crypto.randomUUID(),
      url: input.url,
      name: input.name.trim() || key.split('/').pop() || 'file',
      label: input.label.trim(),
      section: (input.section ?? '').trim() || 'general',
      visibility: input.visibility ?? 'restricted',
      caption: (input.caption ?? '').trim() || null,
      addedByAdminId: adminId,
      addedAt: new Date().toISOString(),
      removedAt: null,
    };
    await this.saveSupplementalEvidence(id, [...existing, item], rawLength);
    return {
      success: true,
      data: item,
      requiresReanalysis: !!report.ciiV45,
    };
  }

  /** R3: soft-removes a supplemental file (kept in the record with who removed it and when). */
  async removeSupplementalEvidenceForAdmin(
    id: string,
    adminId: string,
    evidenceId: string,
  ) {
    const report = await this.assertSupplementalEditable(id);
    const rawEvidence = await this.loadSupplementalEvidence(id);
    const rawLength = Array.isArray(rawEvidence) ? rawEvidence.length : 0;
    const existing = parseSupplementalEvidence(rawEvidence);
    const target = existing.find((i) => i.id === evidenceId && !i.removedAt);
    if (!target) throw new NotFoundException('Supplemental file not found.');
    await this.saveSupplementalEvidence(
      id,
      existing.map((i) =>
        i.id === evidenceId
          ? {
              ...i,
              removedAt: new Date().toISOString(),
              removedByAdminId: adminId,
            }
          : i,
      ),
      rawLength,
    );
    return { success: true, requiresReanalysis: !!report.ciiV45 };
  }

  private async saveSupplementalEvidence(
    reportId: string,
    items: SupplementalEvidenceItem[],
    previousLength: number,
  ) {
    const updated = await this.studentReportsRepository
      .createQueryBuilder()
      .update(StudentReport)
      .set({
        adminSupplementalEvidence: items,
      } as unknown as import('typeorm').QueryDeepPartialEntity<StudentReport>)
      .where('id = :id', { id: reportId })
      .andWhere(
        `("ciiV45Lock" IS NULL OR ("ciiV45Lock"->>'locked') IS DISTINCT FROM 'true')`,
      )
      // optimistic: two Admins editing the list at once must not silently drop one file
      .andWhere(
        `COALESCE(jsonb_array_length("adminSupplementalEvidence"), 0) = :len`,
        { len: previousLength },
      )
      .execute();
    if (!updated.affected) {
      throw new ConflictException(
        'The evidence list changed or the score was locked. Refresh and try again.',
      );
    }
  }

  /** Reports whose CII v4.5 AI analysis is running right now (double click / two admins). */
  private static readonly ciiV45RunsInFlight = new Set<string>();

  /**
   * Runs the CII v4.5 AI evaluation and persists a server-recomputed score snapshot. Admin-only
   * (there is no faculty entrypoint, matching the live product: faculty report review is
   * read-only everywhere else). This method only ever writes `ciiV45`/`ciiV45Lock`.
   */
  async runCiiV45AnalysisForAdmin(id: string, opts: { force?: boolean } = {}) {
    const report = await this.findReportForAdminCii(id);
    // Re-analysing clears the approved lock. For a report that is already PUBLISHED (verified / paid
    // or carrying award badges) that silently strips the score its certificate and rankings rest on,
    // so it needs the same explicit confirmation as sending a published report back for changes.
    const published =
      ['verified', 'paid'].includes(
        String(report.status || '').toLowerCase(),
      ) ||
      (Array.isArray(report.awardBadges) && report.awardBadges.length > 0);
    if (report.ciiV45Lock?.locked && published && opts.force !== true) {
      throw new BadRequestException(
        'This report is already published. Re-running the analysis clears its approved CII lock until you approve the new score; confirm to continue (force=true).',
      );
    }
    return this.persistCiiV45Analysis(report, { adminRescore: true });
  }

  /** Runs the CII v5.0 Hybrid AI call (report-quality /85 only) and validates
   * the structural shape `computeCiiV45Result` requires. Evidence originals are
   * never sent to the model — Admin scores Dimension 7 separately. */
  private async evaluateCiiV45(
    payload: CielPkAiEvaluationPayloadV45,
    reportId: string,
  ): Promise<{
    result: CiiV45Result;
    ciiV45: CiiV45EvaluatorPayload;
    evidenceInspection?: EvidenceInspection;
    model?: string;
  }> {
    const completeness = buildCiiV45InputCompletenessFromEvalPayload(payload);
    const { ciiV45, evidenceInspection, model } =
      await this.aiService.summarize(
        'cii_v4_5_evaluation',
        { ...payload, sourceValidation: { inputCompleteness: completeness } },
        { skipEvidenceImages: true },
      );
    if (!ciiV45) {
      throw new BadRequestException(
        'The AI did not return a readable CII v5.0 evaluation. Please retry.',
      );
    }
    try {
      const normalized = normalizeCiiV5AiPayload({
        ...ciiV45,
        reportId,
        inputFingerprint: payload.input_fingerprint,
        inputCompleteness: completeness,
      });
      const result = computeCiiV45Result(normalized);
      return { result, ciiV45: normalized, evidenceInspection, model };
    } catch (error) {
      if (!(error instanceof CiiV45ValidationError)) throw error;
      console.error(
        `CII v5.0 validation failed for report ${reportId}: ${error.message}`,
        JSON.stringify(ciiV45.sectionScores),
      );
      throw new BadRequestException(
        `The AI returned an invalid CII v5.0 evaluation (${error.message}). Please retry.`,
      );
    }
  }

  private async persistCiiV45Analysis(
    report: StudentReport,
    opts: { adminRescore?: boolean } = {},
  ) {
    assertPacketReadyForAnalysis(report);
    if (!opts.adminRescore && report.ciiV45Lock?.locked) {
      throw new BadRequestException(
        "This report's CII v4.5 score is already locked and cannot be re-analysed.",
      );
    }
    if (FacultyReportsService.ciiV45RunsInFlight.has(report.id)) {
      throw new ConflictException(
        'An analysis is already running for this report. Wait for it to finish, then refresh.',
      );
    }
    FacultyReportsService.ciiV45RunsInFlight.add(report.id);
    try {
      return await this.runAndStoreCiiV45Analysis(report, opts);
    } finally {
      FacultyReportsService.ciiV45RunsInFlight.delete(report.id);
    }
  }

  private async runAndStoreCiiV45Analysis(
    report: StudentReport,
    opts: { adminRescore?: boolean } = {},
  ) {
    const payload = await buildCielPkAiEvaluationPayloadV45(
      report,
      this.s3Service,
    );

    const { result, evidenceInspection, model } = await this.evaluateCiiV45(
      payload,
      report.id,
    );

    // A rescore clears the lock; keep the superseded lock on the record instead of losing it.
    const priorLock = report.ciiV45Lock?.locked ? report.ciiV45Lock : null;
    const priorLocks =
      ((report.ciiV45 as Record<string, unknown> | null)
        ?.previousLocks as unknown[]) ?? [];
    const nextCiiV45 = {
      ...result,
      ...(opts.adminRescore && (priorLock || priorLocks.length)
        ? {
            previousLocks: [
              ...priorLocks,
              ...(priorLock
                ? [
                    {
                      ...priorLock,
                      supersededAt: new Date().toISOString(),
                      reason: 'admin_rescore',
                    },
                  ]
                : []),
            ],
          }
        : {}),
      ...this.carryModerationHistory(report),
      evidenceInspection,
      computedAt: new Date().toISOString(),
      runHistory: [
        ...(
          ((report.ciiV45 as Record<string, unknown> | null)
            ?.runHistory as unknown[]) ?? []
        ).slice(-19),
        {
          score:
            result.diagnosticCII ??
            result.aiReportScore ??
            pickCiiV45DisplayScore(result, null),
          status: result.scoreStatus,
          at: new Date().toISOString(),
          model: model ?? null,
          inspectedImages: evidenceInspection?.inspected.length ?? 0,
          notInspectedFiles: evidenceInspection?.notInspected.length ?? 0,
        },
      ],
    };

    // Same guarded CAS pattern as the v2 path: faculty writes would be blocked while locked;
    // admin rescore clears the lock in the same write.
    const qb = this.studentReportsRepository
      .createQueryBuilder()
      .update(StudentReport)
      .set(
        (opts.adminRescore
          ? { ciiV45: nextCiiV45, ciiV45Lock: () => 'NULL' }
          : {
              ciiV45: nextCiiV45,
            }) as unknown as import('typeorm').QueryDeepPartialEntity<StudentReport>,
      )
      .where('id = :id', { id: report.id });
    if (!opts.adminRescore) {
      qb.andWhere(
        `("ciiV45Lock" IS NULL OR ("ciiV45Lock"->>'locked') IS DISTINCT FROM 'true')`,
      );
    }
    const updateResult = await qb.execute();

    if (!updateResult.affected) {
      throw new BadRequestException(
        "This report's CII v4.5 score is already locked and cannot be re-analysed.",
      );
    }

    return { success: true, data: nextCiiV45 };
  }

  /**
   * A re-analysis starts from a fresh AI baseline, so the Admin's earlier criterion edits are not
   * re-applied; they are kept (never deleted) in `moderationHistory` for the audit trail.
   */
  private carryModerationHistory(report: StudentReport): {
    moderationHistory?: unknown[];
  } {
    const prev = report.ciiV45 as {
      adminModeration?: CiiV45AdminModeration;
      moderationHistory?: unknown[];
    } | null;
    const history = Array.isArray(prev?.moderationHistory)
      ? prev.moderationHistory
      : [];
    const had = prev?.adminModeration;
    if (had && Object.keys(had.edits ?? {}).length) {
      return {
        moderationHistory: [
          ...history,
          {
            supersededAt: new Date().toISOString(),
            reason: 'reanalysis',
            moderation: had,
          },
        ],
      };
    }
    return history.length ? { moderationHistory: history } : {};
  }

  /**
   * R3 Admin review of AI criterion marks. A saved change replaces the AI mark in that criterion's
   * section total (the AI anchor and its mark stay on the criterion as the immutable baseline),
   * recomputes the whole result and appends to an append-only log. Only an unlocked R3 analysis can
   * be reviewed; `criterionEdits[key] = null` restores the AI mark. Dimension 7 is the Admin's own
   * evidence panel and is not edited here.
   */
  async moderateCiiV45ForAdmin(
    id: string,
    adminId: string,
    input: {
      dimension: string;
      criterionEdits: Record<string, number | null>;
      reason: string;
      sourceRef?: string | null;
      expectedRevision?: number;
    },
  ) {
    const report = await this.findReportForAdminCii(id);
    if (report.ciiV45Lock?.locked) {
      throw new BadRequestException(
        "This report's CII score is already locked. Marks can no longer be reviewed.",
      );
    }
    const stored = report.ciiV45 as unknown as CiiV45Result | null;
    if (!stored?.sectionScores) {
      throw new BadRequestException(
        'Run the CII analysis before reviewing criterion marks.',
      );
    }
    if (isCarriedOverCiiRecord(stored)) {
      throw new BadRequestException(CARRIED_OVER_MESSAGE);
    }
    const rubric = resolveCiiV45Rubric(stored.sectionScores);
    if (
      rubric.badgePolicy !== 'L6_QUALIFICATION' ||
      (stored as { rubricVersion?: string }).rubricVersion !==
        CII_V45_RUBRIC_VERSION
    ) {
      throw new BadRequestException(
        'This analysis was produced under an earlier rubric. Re-run the analysis to review criterion marks.',
      );
    }
    if (FacultyReportsService.ciiV45RunsInFlight.has(report.id)) {
      throw new ConflictException(
        'An analysis is running for this report. Wait for it to finish, then review the new marks.',
      );
    }
    const dim = rubric.dimensions.find((d) => d.id === input.dimension);
    if (!dim || dim.id === '7') {
      throw new BadRequestException(
        'Only AI report-quality dimensions can be reviewed here. Dimension 7 is scored in the evidence panel.',
      );
    }
    const current: CiiV45AdminModeration = stored.adminModeration ?? {
      revision: 0,
      edits: {},
      log: [],
    };
    if (
      input.expectedRevision !== undefined &&
      input.expectedRevision !== current.revision
    ) {
      throw new ConflictException(
        'These marks were changed by someone else. Refresh and review them again.',
      );
    }
    const section = stored.sectionScores.find((s) => s.dimension === dim.id)!;
    const edits = { ...current.edits };
    const log = [...current.log];
    const reason = String(input.reason ?? '').trim();
    const sourceRef = String(input.sourceRef ?? '').trim() || null;
    const at = new Date().toISOString();
    let changed = false;
    for (const [key, value] of Object.entries(input.criterionEdits ?? {})) {
      const def = dim.criteria.find((c) => c.key === key);
      const crit = section.criterionScores.find((c) => c.criterion === key);
      if (!def || !crit) {
        throw new BadRequestException(`Unknown criterion ${dim.id}.${key}.`);
      }
      const aiScore =
        crit.anchor === 'P'
          ? null
          : def.weight * CII_V45_ANCHOR_FACTORS[crit.anchor];
      const k = `${dim.id}.${key}`;
      const before = edits[k]?.points ?? aiScore;
      const sameAsAi =
        typeof value === 'number' &&
        aiScore !== null &&
        Math.abs(value - aiScore) < 1e-9;
      if (value === null || sameAsAi) {
        if (edits[k]) {
          delete edits[k];
          changed = true;
          log.push({
            dimension: dim.id,
            criterion: key,
            from: before,
            to: aiScore,
            aiScore,
            reason,
            sourceRef,
            actorId: adminId,
            at,
          });
        }
        continue;
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new BadRequestException(`Enter a number for ${dim.id}.${key}.`);
      }
      if (edits[k] && Math.abs(edits[k].points - value) < 1e-9) continue;
      edits[k] = { points: value, reason, sourceRef, actorId: adminId, at };
      changed = true;
      log.push({
        dimension: dim.id,
        criterion: key,
        from: before,
        to: value,
        aiScore,
        reason,
        sourceRef,
        actorId: adminId,
        at,
      });
    }
    if (!changed) {
      return { success: true, data: report.ciiV45, unchanged: true };
    }
    if (reason.length < 8) {
      throw new BadRequestException(
        'Give a reason of at least 8 characters for the mark change.',
      );
    }
    const moderation: CiiV45AdminModeration = {
      revision: current.revision + 1,
      edits,
      log,
    };
    let next: CiiV45Result;
    try {
      next = computeCiiV45Result({
        ...(stored as unknown as CiiV45EvaluatorPayload),
        adminModeration: moderation,
      });
    } catch (error) {
      if (error instanceof CiiV45ValidationError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    const updateQb = this.studentReportsRepository
      .createQueryBuilder()
      .update(StudentReport)
      .set({
        ciiV45: next,
      } as unknown as import('typeorm').QueryDeepPartialEntity<StudentReport>)
      .where('id = :id', { id: report.id })
      .andWhere(
        `("ciiV45Lock" IS NULL OR ("ciiV45Lock"->>'locked') IS DISTINCT FROM 'true')`,
      )
      .andWhere(
        `COALESCE(("ciiV45"->'adminModeration'->>'revision')::int, 0) = :rev`,
        { rev: current.revision },
      );
    // Bound to the analysis the Admin read: a re-run in between (fresh baseline, revision back to
    // 0) must not be overwritten with a result derived from the old analysis.
    const readAt = (stored as { computedAt?: string }).computedAt;
    if (readAt) {
      updateQb.andWhere(`"ciiV45"->>'computedAt' = :readAt`, { readAt });
    }
    const updated = await updateQb.execute();
    if (!updated.affected) {
      throw new ConflictException(
        'These marks were changed by someone else, or the score was locked. Refresh and try again.',
      );
    }
    return { success: true, data: next };
  }

  /**
   * R3: after approval, awards a pending L6 once the sourced sustained-impact confirmations are
   * recorded. It never changes the CII or the approval hash: only the badge fields and the
   * qualification record on the lock and the stored result.
   */
  async qualifyCiiV45L6ForAdmin(
    id: string,
    adminId: string,
    input: Omit<CiiV45L6Confirmations, 'confirmedByAdminId' | 'confirmedAt'>,
  ) {
    const report = await this.findReportForAdminCii(id);
    const lock = report.ciiV45Lock;
    if (!lock?.locked) {
      throw new BadRequestException(
        'Approve the score first. L6 qualification applies to an approved 90+ CII.',
      );
    }
    if (lock.badgeStatus !== 'L6_PENDING_QUALIFICATION') {
      throw new BadRequestException(
        'This approval has no pending L6 qualification.',
      );
    }
    const stored = report.ciiV45 as unknown as CiiV45Result | null;
    if (!stored?.sectionScores) {
      throw new BadRequestException('The approved analysis is missing.');
    }
    const score = lock.adminApprovedScore ?? stored.finalCII;
    const confirmations: CiiV45L6Confirmations = {
      observedRetention: input.observedRetention === true,
      communityOwnership: input.communityOwnership === true,
      externalCorroboration: input.externalCorroboration === true,
      sourceRef: String(input.sourceRef ?? '').trim(),
      confirmedByAdminId: adminId,
      confirmedAt: new Date().toISOString(),
    };
    const l6 = assessCiiV45L6(score, stored.sectionScores, confirmations);
    if (l6.status !== 'QUALIFIED') {
      throw new BadRequestException(
        `L6 qualification is not met: ${l6.reasons.join('; ')}.`,
      );
    }
    const award = resolveCiiV45BadgeR3(score, true);
    const updated = await this.studentReportsRepository
      .createQueryBuilder()
      .update(StudentReport)
      .set({
        ciiV45: {
          ...(stored as unknown as Record<string, unknown>),
          finalBadge: award.badge,
          badgeStatus: award.status,
          l6Assessment: l6,
          l6Qualification: confirmations,
        },
        ciiV45Lock: {
          ...lock,
          finalBadge: award.badge,
          badgeStatus: award.status,
          l6Qualification: confirmations,
        },
      } as unknown as import('typeorm').QueryDeepPartialEntity<StudentReport>)
      .where('id = :id', { id: report.id })
      .andWhere(`("ciiV45Lock"->>'locked') = 'true'`)
      .andWhere(`("ciiV45Lock"->>'badgeStatus') = 'L6_PENDING_QUALIFICATION'`)
      .execute();
    if (!updated.affected) {
      throw new ConflictException(
        'The approval changed while you were confirming. Refresh and try again.',
      );
    }
    return { success: true, data: { badge: award.badge, l6Assessment: l6 } };
  }

  /**
   * Approves and hash-locks the CII v5.0 Hybrid score. Admin-only, same as the run step.
   * `RESUBMISSION_REQUIRED` / `ADMIN_REVIEW_REQUIRED` are warnings for the analyser UI — Admin
   * may still publish the displayed score. A v5.0 run with Dimension 7 still pending must
   * include the Admin evidence assessment in this same request. The report's live data must
   * still hash to the same `inputFingerprint` the analysis ran against.
   */
  async approveCiiV45ForAdmin(
    id: string,
    adminId: string,
    note?: string,
    adminAdjustedScore?: number,
    scoreModerationReason?: string,
    evidenceCriteria?: Array<{
      criterion: string;
      anchor: 0 | 1 | 2 | 3 | 4;
      reasoningSummary?: string;
      evidenceIds?: string[];
    }>,
    exceptionalFeatureAdminVerified?: boolean,
    l6Qualification?: Omit<
      CiiV45L6Confirmations,
      'confirmedByAdminId' | 'confirmedAt'
    >,
  ) {
    const report = await this.findReportForAdminCii(id);
    return this.persistCiiV45Approval(
      report,
      adminId,
      note,
      adminAdjustedScore,
      scoreModerationReason,
      evidenceCriteria,
      exceptionalFeatureAdminVerified,
      l6Qualification,
    );
  }

  private async persistCiiV45Approval(
    report: StudentReport,
    adminId: string,
    note?: string,
    adminAdjustedScore?: number,
    scoreModerationReason?: string,
    evidenceCriteria?: Array<{
      criterion: string;
      anchor: 0 | 1 | 2 | 3 | 4;
      reasoningSummary?: string;
      evidenceIds?: string[];
    }>,
    exceptionalFeatureAdminVerified?: boolean,
    l6Qualification?: Omit<
      CiiV45L6Confirmations,
      'confirmedByAdminId' | 'confirmedAt'
    >,
  ) {
    // Confirming the CII publishes the report (status -> verified), so it must follow the same
    // gate as the plain Approve action: never publish a draft, or a report that was just sent back
    // for revision and has not been resubmitted yet.
    const currentStatus = String(report.status || '')
      .trim()
      .toLowerCase();
    if (['draft', 'continue', ''].includes(currentStatus)) {
      throw new BadRequestException(
        'This report has not been submitted yet and cannot be approved.',
      );
    }
    if (['revision', 'rejected'].includes(currentStatus)) {
      throw new BadRequestException(
        'This report was sent back for revision. It can be accepted only after the student resubmits it.',
      );
    }
    const storedRaw = report.ciiV45 as unknown as
      | CiiV45Result
      | null
      | undefined;

    if (!storedRaw) {
      throw new BadRequestException(
        'Run the CII v4.5 analysis before approving.',
      );
    }
    if (report.ciiV45Lock?.locked) {
      throw new BadRequestException(
        "This report's CII v4.5 score is already locked.",
      );
    }
    if (isCarriedOverCiiRecord(storedRaw)) {
      throw new BadRequestException(CARRIED_OVER_MESSAGE);
    }

    let stored = storedRaw;
    const evidenceStatus = stored.adminEvidenceAssessment?.status;
    const isV5Pending =
      stored.frameworkVersion === '5.0' || evidenceStatus === 'PENDING';
    if (isV5Pending && evidenceStatus !== 'ASSESSED') {
      const exceptional = stored.exceptionalFeature
        ? {
            ...stored.exceptionalFeature,
            adminVerified: exceptionalFeatureAdminVerified === true,
          }
        : stored.exceptionalFeature;
      try {
        stored = computeCiiV45Result(
          applyAdminEvidenceAssessment(stored, {
            assessorId: adminId,
            assessedAt: new Date().toISOString(),
            criteria: completeAdminEvidenceCriteria(evidenceCriteria),
            exceptionalFeature: exceptional,
          }),
        );
      } catch (error) {
        if (error instanceof CiiV45ValidationError) {
          if (evidenceCriteria?.length) {
            throw new BadRequestException(error.message);
          }
          // Legacy/incomplete snapshots have no Dimension-7 shape — publish the displayed score.
        } else {
          throw error;
        }
      }
    }

    const aiRecommendedScore = pickCiiV45DisplayScore(
      stored,
      report.ciiV45Lock,
    );
    if (aiRecommendedScore == null) {
      throw new BadRequestException(
        'Run the CII v4.5 analysis before approving.',
      );
    }

    // Recompute the fingerprint fresh from the report's CURRENT live data — the same protective
    // role the v2 path's fresh-integrity-holds recheck plays, but via content hash: if a section
    // was edited or an evidence file changed since the analysis ran, the fingerprint will not
    // match the stored one and the stale evaluation must not be published.
    const liveFingerprint = computeCiiV45InputFingerprint(
      report,
      (await buildCielPkAiEvaluationPayloadV45(report, this.s3Service))
        .uploaded_evidence_files,
    );
    if (liveFingerprint !== stored.inputFingerprint) {
      throw new BadRequestException(
        'This report has changed since the analysis ran. Re-run the analysis before approving.',
      );
    }

    void adminAdjustedScore;
    void scoreModerationReason;
    const adminApprovedScore = aiRecommendedScore;

    // Which badge rule this analysis was scored under. R1/R2 keep the cumulative quality gates they
    // were produced with; R3 uses the L6 qualification (a 90+ CII is kept and L6 stays pending
    // without it, never replaced by L5).
    // A legacy snapshot without sections has no rubric to read; it keeps the original gate rule.
    const hasSections =
      Array.isArray(stored.sectionScores) && stored.sectionScores.length > 0;
    const rubric = resolveCiiV45Rubric(hasSections ? stored.sectionScores : []);
    // R3 only when the analysis was explicitly stamped R3 by the engine: an unrecognised or odd
    // shape never silently takes the new badge rule.
    const r3 =
      hasSections &&
      rubric.badgePolicy === 'L6_QUALIFICATION' &&
      (stored as { rubricVersion?: string }).rubricVersion ===
        CII_V45_RUBRIC_VERSION;
    const storedR3 = stored as unknown as CiiV45Result;
    // The Admin criterion edits already in force are the moderation; the lock keeps the AI baseline.
    const hasModeration = r3 && storedR3.moderated === true;
    const moderationReason = hasModeration
      ? 'Admin reviewed AI criterion marks before approval.'
      : undefined;
    const approvedAt = new Date().toISOString();
    const l6Input: CiiV45L6Confirmations | undefined =
      r3 && l6Qualification
        ? {
            observedRetention: l6Qualification.observedRetention === true,
            communityOwnership: l6Qualification.communityOwnership === true,
            externalCorroboration:
              l6Qualification.externalCorroboration === true,
            sourceRef: String(l6Qualification.sourceRef ?? '').trim(),
            confirmedByAdminId: adminId,
            confirmedAt: approvedAt,
          }
        : undefined;
    const l6 = r3
      ? assessCiiV45L6(adminApprovedScore, stored.sectionScores, l6Input)
      : undefined;
    const r3Badge = r3
      ? resolveCiiV45BadgeR3(adminApprovedScore, l6?.status === 'QUALIFIED')
      : null;
    const finalBadge = r3
      ? r3Badge!.badge
      : resolveBadgeForScore(adminApprovedScore, stored.qualityGates);
    // R3 audit baseline: what the AI proposed plus the Admin's evidence marks, before any edit.
    const baselineRecommended =
      r3 &&
      typeof storedR3.aiProposalScore === 'number' &&
      typeof storedR3.adminEvidenceScore === 'number'
        ? Math.round(
            (storedR3.aiProposalScore + storedR3.adminEvidenceScore + 1e-9) *
              10,
          ) / 10
        : aiRecommendedScore;

    const decisionRecord = {
      reportId: report.id,
      inputFingerprint: stored.inputFingerprint,
      aiRecommendedScore: baselineRecommended,
      adminApprovedScore,
      scoreWasModerated: hasModeration,
      scoreModerationReason: hasModeration ? moderationReason : null,
      badge: finalBadge?.name ?? null,
      adminId,
      approvedAt,
      note: note || '',
      ...(r3
        ? {
            rubricVersion: rubric.version,
            badgeStatus: r3Badge!.status,
            l6Qualification: l6Input ?? null,
            moderationDigest: hasModeration
              ? crypto
                  .createHash('sha256')
                  .update(JSON.stringify(storedR3.adminModeration ?? null))
                  .digest('hex')
              : null,
          }
        : {}),
    };
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify(decisionRecord))
      .digest('hex');

    const nextCiiV45 = {
      ...(stored as unknown as Record<string, unknown>),
      finalCII: adminApprovedScore,
      finalBadge,
      ...(r3
        ? {
            candidateBadge: r3Badge!.candidate,
            badgeStatus: r3Badge!.status,
            l6Assessment: l6,
            // explicit: an earlier approval's confirmations must not survive unlock + re-approval
            l6Qualification: l6Input ?? undefined,
          }
        : {}),
    };
    const nextCiiV45Lock: StudentReport['ciiV45Lock'] = {
      locked: true,
      hash,
      lockedAt: approvedAt,
      lockedByAdminId: adminId,
      adminNote: note,
      inputFingerprint: stored.inputFingerprint,
      scoreStatusAtLock: 'FINAL',
      aiRecommendedScore: baselineRecommended,
      adminApprovedScore,
      scoreWasModerated: hasModeration,
      scoreModerationReason: hasModeration ? moderationReason : undefined,
      finalBadge,
      ...(r3
        ? {
            rubricVersion: rubric.version,
            candidateBadge: r3Badge!.candidate,
            badgeStatus: r3Badge!.status,
            l6Qualification: l6Input ?? null,
          }
        : {}),
    };

    const privateCandidate = isPrivateCandidateOpportunity(report.opportunity);
    const facultyNow = String(report.faculty_status || '')
      .trim()
      .toLowerCase();
    let nextFacultyStatus = report.faculty_status;
    if (facultyNow !== 'rejected') {
      if (privateCandidate) {
        if (
          facultyNow !== 'approved' &&
          facultyNow !== 'not_applicable' &&
          facultyNow !== 'not_required'
        ) {
          nextFacultyStatus = 'not_applicable';
        }
      } else if (facultyNow !== 'approved') {
        nextFacultyStatus = 'approved';
      }
    }
    const nextAdminApprovedAt = report.adminApprovedAt ?? new Date();
    const nextPartnerStatus = isReportPartnerStepSatisfied(
      report.partner_status,
    )
      ? report.partner_status
      : 'not_applicable';

    const updateResult = await this.studentReportsRepository
      .createQueryBuilder()
      .update(StudentReport)
      .set({
        ciiV45: nextCiiV45,
        ciiV45Lock: nextCiiV45Lock,
        admin_status: 'approved',
        faculty_status: nextFacultyStatus,
        partner_status: nextPartnerStatus,
        adminApprovedAt: nextAdminApprovedAt,
        status: 'verified',
      } as unknown as import('typeorm').QueryDeepPartialEntity<StudentReport>)
      .where('id = :id', { id: report.id })
      .andWhere(
        `("ciiV45Lock" IS NULL OR ("ciiV45Lock"->>'locked') IS DISTINCT FROM 'true')`,
      )
      .execute();

    if (!updateResult.affected) {
      throw new BadRequestException(
        "This report's CII v4.5 score is already locked.",
      );
    }

    await this.approveAttendanceLogsOnFlashCardLock(report, adminId);

    // Confirm is the Admin publish click. verifyReport emails skip when admin_status is
    // already approved, so send the stakeholder package from here once the lock is committed.
    if (
      typeof this.studentReportsService.notifyPackagePublishedAfterCiiLock ===
      'function'
    ) {
      void this.studentReportsService
        .notifyPackagePublishedAfterCiiLock(report.id)
        .catch((err) =>
          this.logger.warn(
            `Publish package notification failed after CII confirm for report ${report.id}: ${(err as Error)?.message}`,
          ),
        );
    }

    return {
      success: true,
      data: { ciiV45: nextCiiV45, ciiV45Lock: nextCiiV45Lock },
    };
  }

  /** Confirm pending attendance when Faculty / CIEL PK locks the flash-card score. */
  private async approveAttendanceLogsOnFlashCardLock(
    report: StudentReport,
    actorId: string,
  ): Promise<void> {
    const projectId = String(
      report.opportunityId || report.project_id || '',
    ).trim();
    if (!projectId) return;

    const studentId = String(
      report.studentId || report.student?.id || '',
    ).trim();
    let logs: AttendanceLog[] = [];
    try {
      logs = await this.attendanceLogsRepository.find({
        where: { projectId },
        relations: ['participant'],
      });
    } catch {
      return;
    }

    const seed = logs.find(
      (log) => log.participant?.studentId === studentId,
    )?.participant;
    const now = new Date();
    const toApprove = logs.filter((log) => {
      const status = String(log.approvalStatus || '')
        .trim()
        .toLowerCase();
      if (status === 'approved' || status === 'rejected') return false;
      if (studentId && log.participant?.studentId === studentId) return true;
      if (
        seed?.isTeamLead &&
        seed.applicationId &&
        log.participant?.applicationId === seed.applicationId
      ) {
        return true;
      }
      if (
        seed?.isTeamLead &&
        seed.teamId &&
        log.participant?.teamId === seed.teamId
      ) {
        return true;
      }
      return !studentId && (status === 'pending' || status === '');
    });
    if (!toApprove.length) return;

    for (const log of toApprove) {
      log.approvalStatus = 'approved';
      log.entryStatus = 'verified';
      log.approvalActorUserId = actorId;
      log.approvalActionAt = now;
      log.approvalActionReason = 'Approved with faculty flash-card score lock';
    }
    try {
      await this.attendanceLogsRepository.save(toApprove);
    } catch {
      // Flash-card lock already persisted — do not fail CII confirm if hours write lags.
    }
  }

  /** Scoping for runIndependentAiAnalysis, split out by caller role — previously this method
   * took no scope at all (any faculty could run it against any report id, university/ciel_admin
   * had no route yet). Faculty reuses the same assignment-based scope as the admin CII run;
   * university is restricted to reports whose student's profile matches the caller's university
   * org (same rule FacultyUniversityScopeService uses elsewhere); ciel_admin/CIEL PK has no scope
   * restriction, matching SUPER_ADMIN's usual platform-wide access. */
  private async findReportForIndependentAnalysis(
    reportId: string,
    userId: string,
    userRole: 'faculty' | 'university' | 'ciel_admin',
    scope?: { facultyEmail?: string; universityOrganizationName?: string },
  ): Promise<StudentReport> {
    if (userRole === 'faculty') {
      return this.findAssignedReportForAction(
        reportId,
        userId,
        scope?.facultyEmail || '',
      );
    }

    const report = await this.studentReportsRepository.findOne({
      where: { id: reportId },
      relations: ['student'],
    });
    if (!report) {
      throw new NotFoundException('Report not found.');
    }

    if (userRole === 'university') {
      const orgNameNorm = this.facultyUniversityScopeService.normalizeOrgName(
        scope?.universityOrganizationName || '',
      );
      const matches =
        !!orgNameNorm &&
        this.facultyUniversityScopeService.studentProfileMatchesOrganization(
          report.student,
          orgNameNorm,
        );
      if (!matches) {
        throw new NotFoundException(
          'Report not found, or not from a student at your university.',
        );
      }
    }

    return report;
  }

  /**
   * Independent re-runs score report quality only. Re-apply the locked Admin Dim 7
   * so the stored wall score is the combined /100 CII, not the /85 AI mix.
   */
  private combineIndependentAnalysisWithLockedEvidence(
    independentPayload: CiiV45EvaluatorPayload,
    locked: CiiV45Result | null,
  ): CiiV45Result {
    const criteria = lockedAdminEvidenceCriteria(locked);
    if (!criteria) return computeCiiV45Result(independentPayload);
    try {
      return computeCiiV45Result(
        applyAdminEvidenceAssessment(independentPayload, {
          assessorId: criteria.assessorId,
          assessedAt: criteria.assessedAt,
          criteria: criteria.criteria,
          extraMile: locked?.extraMileUplift,
          exceptionalFeature: locked?.exceptionalFeature,
        }),
      );
    } catch {
      return computeCiiV45Result(independentPayload);
    }
  }

  /**
   * Run Independent AI Analysis from My Impact Wall.
   *
   * This is for authorized stakeholders (Faculty, University, CIEL PK) to run
   * additional AI analysis on an already-approved record WITHOUT overwriting
   * the admin-approved score.
   *
   * - Uses the same CII v4.5 rubric/calculator as the admin run
   * - Results stored in `independentAiAnalyses` array
   * - Creates an audit trail with who ran it and when
   * - The admin-approved record remains unchanged
   * - Scoped per caller role — see findReportForIndependentAnalysis.
   */
  async runIndependentAiAnalysis(
    reportId: string,
    userId: string,
    userRole: 'faculty' | 'university' | 'ciel_admin',
    userName?: string,
    note?: string,
    scope?: { facultyEmail?: string; universityOrganizationName?: string },
  ) {
    const report = await this.findReportForIndependentAnalysis(
      reportId,
      userId,
      userRole,
      scope,
    );

    // Only allow independent analysis on locked (approved) records
    if (!report.ciiV45Lock?.locked) {
      throw new BadRequestException(
        'Independent AI analysis can only be run on admin-approved records.',
      );
    }

    // Build the AI evaluation payload (same as the admin run)
    const aiPayload = await buildCielPkAiEvaluationPayloadV45(
      report,
      this.s3Service,
    );

    // Same evaluate-with-one-fallback-attempt flow as the admin run.
    // Reuse locked Admin Dim 7 so the stored score is comparable /100, not the /85 mix.
    const { ciiV45 } = await this.evaluateCiiV45(aiPayload, report.id);
    const ciiResult = this.combineIndependentAnalysisWithLockedEvidence(
      ciiV45,
      report.ciiV45 as unknown as CiiV45Result | null,
    );

    // Build the independent analysis record
    const analysisId = crypto.randomUUID();
    const runAt = new Date().toISOString();

    const independentAnalysis = {
      id: analysisId,
      runAt,
      runByUserId: userId,
      runByRole: userRole,
      runByName: userName,
      score: pickCiiV45DisplayScore(ciiResult, null) ?? ciiResult.aiReportScore,
      badge: ciiResult.recommendedBadge ?? ciiResult.diagnosticBadge,
      sections: ciiResult.sectionScores.map((s) => ({
        dimension: s.dimension,
        name: s.name,
        maximumPoints: s.maximumPoints,
        score: s.score,
      })),
      extraMileUplift: { total: ciiResult.extraMileUplift.total },
      integrityPenalty: ciiResult.integrityPenalty.points,
      feedback: ciiV45.studentFeedback || undefined,
      note: note || undefined,
    };

    // Append to the existing array (don't overwrite)
    const existingAnalyses = report.independentAiAnalyses || [];
    const updatedAnalyses = [...existingAnalyses, independentAnalysis];

    // Update the report with the new analysis
    await this.studentReportsRepository.update(report.id, {
      independentAiAnalyses:
        updatedAnalyses as StudentReport['independentAiAnalyses'],
    });

    return {
      success: true,
      data: {
        analysis: independentAnalysis,
        // Also return the original admin-approved score for comparison
        adminApprovedScore:
          report.ciiV45Lock?.adminApprovedScore ??
          pickCiiV45DisplayScore(report.ciiV45, report.ciiV45Lock) ??
          null,
        aiRecommendedScore:
          report.ciiV45Lock?.aiRecommendedScore ??
          pickCiiV45DisplayScore(report.ciiV45, report.ciiV45Lock) ??
          null,
      },
    };
  }

  /** Batch counterpart to runIndependentAiAnalysis — the actual "run for the whole batch" action
   * a faculty/university/CIEL PK caller triggers from their Community Service pool. Each report
   * runs the identical per-report method (same scoping, same lock requirement, same audit-trail
   * append), so a fresh, dated entry lands in that student's own `independentAiAnalyses` history —
   * this per-report history IS the "trend" surfaced on My Impact Wall; there is no separate trend
   * store to keep in sync. Runs sequentially and never throws for an individual failure (a locked
   * report elsewhere in the batch, one outside the caller's scope, a transient AI error) so one bad
   * id can't abort everyone else's update — each outcome is reported back instead. */
  private static readonly MAX_BATCH_SIZE = 100;

  async runIndependentAiAnalysisBatch(
    reportIds: string[],
    userId: string,
    userRole: 'faculty' | 'university' | 'ciel_admin',
    userName?: string,
    note?: string,
    scope?: { facultyEmail?: string; universityOrganizationName?: string },
  ) {
    const ids = Array.from(new Set((reportIds || []).filter(Boolean)));
    if (ids.length === 0) {
      throw new BadRequestException(
        'reportIds must include at least one report id.',
      );
    }
    if (ids.length > FacultyReportsService.MAX_BATCH_SIZE) {
      throw new BadRequestException(
        `A single batch run is limited to ${FacultyReportsService.MAX_BATCH_SIZE} reports at a time — split this into more than one run.`,
      );
    }

    const results: Array<{
      reportId: string;
      success: boolean;
      score?: number;
      error?: string;
    }> = [];

    for (const reportId of ids) {
      try {
        const result = await this.runIndependentAiAnalysis(
          reportId,
          userId,
          userRole,
          userName,
          note,
          scope,
        );
        results.push({
          reportId,
          success: true,
          score: result.data.analysis.score ?? undefined,
        });
      } catch (err) {
        results.push({
          reportId,
          success: false,
          error: err instanceof Error ? err.message : 'Unknown error',
        });
      }
    }

    return {
      success: true,
      data: {
        total: ids.length,
        succeeded: results.filter((r) => r.success).length,
        failed: results.filter((r) => !r.success).length,
        results,
      },
    };
  }
}
