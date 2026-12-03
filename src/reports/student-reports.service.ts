import { RecordIdsService } from '../record-ids/record-ids.service';
import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { NotificationsService } from '../notifications/notifications.service';
import {
  REPORT_PACKAGE_LOCKED_MESSAGE,
  isReportPackageReleased,
} from './report-package-release.util';
import { communityServicePublicCode } from '../opportunities/opportunity-approval-tracker.util';
import { FollowUpsService } from '../followups/followups.service';
import { ResourceContributorsService } from '../resource-contributors/resource-contributors.service';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, In, QueryFailedError, Repository } from 'typeorm';
import { StudentReport } from './entities/student-report.entity';
import { Opportunity } from '../opportunities/entities/opportunity.entity';
import { OpportunityApplicationsService } from '../opportunities/opportunity-applications.service';
import {
  REPORTING_WINDOW_CLOSED_MESSAGE,
  canEditOrSubmitReport,
  getReportingCloseDate,
} from '../opportunities/opportunity-timeline.util';
import {
  pickCiiV45DisplayBadge,
  pickCiiV45DisplayScore,
} from './cii-v4-5-display.util';
import { Participation } from '../engagement/entities/participant.entity';
import { S3Service } from '../common/s3.service';
import { AttendanceLog } from '../engagement/entities/attendance-log.entity';

import { User } from '../users/entities/user.entity';
import { UserRole } from '../users/enums/user-role.enum';
import { MailService } from '../mail/mail.service';

import { EngagementService } from '../engagement/engagement.service';
import {
  enrollmentLooksLikeTeam,
  findCanonicalTeamLeadParticipation,
  findCanonicalTeamLeadStudentId,
  findPreferredProjectEnrollment,
  groupSiblingSeats,
  loadSameTeamParticipations,
  resolveCanonicalLeadStudentIdForViewer,
} from '../engagement/team-lead-canonical.util';
import { Payment, PaymentStatus } from '../payments/entities/payment.entity';
import {
  formatCertificateVerificationCode,
  buildImpactVerifyUrl as buildImpactVerifyUrlShared,
} from './certificate-verification-code.util';
import { ReportPartnerApprovalSettingsService } from './report-partner-approval-settings.service';
import { isReportPartnerStepSatisfied } from './report-partner-approval.util';
import { collectReportEvidenceFiles } from './collect-report-evidence.util';
import {
  computeReportProgress,
  isReportSubmittedStatus,
  redactDraftRowForNonAdmin,
} from './report-progress.util';
import { setNestedProperty as setNestedPropertyUtil } from './nested-path.util';
import { persistSection8Visibility } from './media-visibility.util';
import {
  FACULTY_SUPERVISION_PENDING,
  SUPERVISION_REQUEST_RESEND_MS,
  namedSupervisorEmail,
  opportunitySupervisorEmails,
  supervisionRequiredForReport,
} from './report-supervision.util';
import {
  applyEvidenceAccess,
  type EvidenceViewerRole,
} from './evidence-access.util';
import {
  buildReportPackageNotices,
  buildReportReviewPackage,
  reviewPackageIncludesAnalysis,
  type ReportReviewPackage,
} from './review-package.util';
import {
  isPrivateCandidateOpportunity,
  reviewRouteForOpportunity,
} from '../opportunities/private-candidate.util';
import {
  redactCiiV45Fields,
  redactIndependentAnalysesForExternal,
  type CiiV45LockInput,
} from './cii-v4-5-redaction.util';
import {
  buildStudentReportPageUrl,
  type StudentReportPageView,
} from './student-report-view-url.util';
import { buildCielPkAiEvaluationPayload } from './build-ciel-pk-ai-evaluation-payload.util';
import { validateReportSectionsForSubmit } from './report-submit-validation.util';
import {
  scoreCommunityAward,
  communityAwardInputsFromReport,
  resolveDisplayCii,
  resolveReportDisplayHours,
  isCiiFacultyLocked,
  communityServiceLevel,
  isCommunityAwardLiveReport,
  isCommunityAwardMedalReport,
  hoursFromAttendanceLog,
  attendanceLogCountsTowardHours,
  requiredHoursPerStudentFromOpportunity,
  type CommunityServiceLevel,
} from './community-award.util';
import { trackingOrganizationName } from './tracking-org-name.util';

/** `String()` over a loosely-typed form value (same coercion; typed so the linter knows it is not a bare object). */
function stringifyLoose(value: unknown): string {
  return String(value as { toString(): string });
}

/** Section 4 as submitted by the wizard: project-level totals plus per-activity reach. */
type Section4Like =
  | {
      project_summary?: { distinct_total_beneficiaries?: unknown } | null;
      distinct_total_beneficiaries?: unknown;
      total_beneficiaries?: unknown;
      activity_blocks?: unknown;
    }
  | null
  | undefined;

type ActivityBlockLike =
  | { unique_beneficiaries?: unknown; beneficiaries_reached?: unknown }
  | null
  | undefined;

/** Section 3 primary SDG as stored / submitted (UN codes and form ids may both be present). */
type PrimarySdgLike = {
  goal_number?: unknown;
  target_code?: unknown;
  target_id?: unknown;
  indicator_code?: unknown;
  indicator_id?: unknown;
  [key: string]: unknown;
};

type Section3Like =
  | {
      primary_sdg?: PrimarySdgLike | null;
      contribution_intent_statement?: unknown;
      sdgs?: unknown;
      secondary_sdgs?: unknown;
      [key: string]: unknown;
    }
  | null
  | undefined;

/** Opportunity JSON columns (`timeline` / `location` are untyped on the entity). */
type OpportunityTimelineLike =
  | {
      type?: string;
      start_date?: string;
      end_date?: string;
      expected_hours?: number | string;
      location_district?: string;
      location_province?: string;
      location_country?: string;
    }
  | null
  | undefined;

type OpportunityLocationLike =
  | { city?: string; district?: string; province?: string; country?: string }
  | null
  | undefined;

/** Multipart report body after dot-path expansion (see parseFormData). */
type ParsedReportFormData = {
  opportunityId?: string;
  project_id?: string;
  submit?: unknown;
  is_submit?: unknown;
  final_submit?: unknown;
  action?: unknown;
  cii_index?: unknown;
  section1?: StudentReport['section1'];
  section2?: StudentReport['section2'];
  section3?: StudentReport['section3'];
  section4?: StudentReport['section4'];
  section5?: StudentReport['section5'];
  section6?: StudentReport['section6'];
  section7?: StudentReport['section7'];
  section8?: StudentReport['section8'];
  section9?: StudentReport['section9'];
  section10?: StudentReport['section10'];
  section11?: unknown;
};

/** Listing query as received from the controllers (page/limit may be numeric strings). */
type ReportListQuery = {
  status?: string;
  organizationId?: string;
  studentId?: string;
  page?: number | string;
  limit?: number | string;
  includeHidden?: unknown;
  q?: unknown;
  dateFrom?: unknown;
  dateTo?: unknown;
};

/** Project-level total, or the sum of each activity's unique reach when that field is no longer on the form. */
function distinctBeneficiariesFromSection4(
  section4: Section4Like,
): number | string | null {
  const summary =
    section4?.project_summary?.distinct_total_beneficiaries ??
    section4?.distinct_total_beneficiaries ??
    section4?.total_beneficiaries;
  if (
    summary !== undefined &&
    summary !== null &&
    stringifyLoose(summary).trim() !== ''
  ) {
    return summary as number | string;
  }
  const blocks = Array.isArray(section4?.activity_blocks)
    ? (section4.activity_blocks as ActivityBlockLike[])
    : [];
  let sum = 0;
  let any = false;
  for (const block of blocks) {
    const raw = block?.unique_beneficiaries || block?.beneficiaries_reached;
    const count = Number(stringifyLoose(raw ?? '').replace(/,/g, ''));
    if (Number.isFinite(count) && count > 0) {
      sum += count;
      any = true;
    }
  }
  return any ? sum : null;
}

@Injectable()
export class StudentReportsService {
  private readonly logger = new Logger(StudentReportsService.name);

  constructor(
    @InjectRepository(Opportunity)
    private readonly opportunitiesRepository: Repository<Opportunity>,
    @InjectRepository(Participation)
    private readonly participantRepository: Repository<Participation>,
    @InjectRepository(StudentReport)
    private studentReportsRepository: Repository<StudentReport>,
    @InjectRepository(AttendanceLog)
    private readonly attendanceLogsRepository: Repository<AttendanceLog>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    private readonly s3Service: S3Service,
    private readonly engagementService: EngagementService,
    private readonly mailService: MailService,
    private readonly configService: ConfigService,
    private readonly reportPartnerApprovalSettings: ReportPartnerApprovalSettingsService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional()
    private readonly opportunityApplicationsService?: OpportunityApplicationsService,
    @Optional() private readonly recordIds?: RecordIdsService,
    @Optional() private readonly followUpsService?: FollowUpsService,
    @Optional()
    private readonly resourceContributorsService?: ResourceContributorsService,
  ) {}

  private hasMeaningfulObjectValue(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    return Object.values(value as Record<string, unknown>).some((v) => {
      if (Array.isArray(v)) return v.length > 0;
      if (v && typeof v === 'object') return this.hasMeaningfulObjectValue(v);
      return v !== null && v !== undefined && stringifyLoose(v).trim() !== '';
    });
  }

  private parseOptionalInteger(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return null;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  private pickOptionalString(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    const trimmed = stringifyLoose(value).trim();
    return trimmed || null;
  }

  private formatBaselineEvidenceSource(
    section2?: StudentReport['section2'],
  ): string {
    if (!section2) return 'Unknown';
    if (section2.baseline_evidence === 'Other') {
      return section2.baseline_evidence_other?.trim() || 'Other Sources';
    }

    const raw = section2.baseline_evidence as string | string[] | undefined;
    if (Array.isArray(raw)) {
      return (
        raw
          .map((entry) => String(entry).trim())
          .filter(Boolean)
          .join(', ') || 'Unknown'
      );
    }

    return raw?.trim() || 'Unknown';
  }

  private syncSection3Metadata(
    report: StudentReport,
    section3: Section3Like,
  ): void {
    const primarySdg = section3?.primary_sdg;
    const goalNumber = this.parseOptionalInteger(primarySdg?.goal_number);
    const targetCode = this.pickOptionalString(
      primarySdg?.target_code ?? primarySdg?.target_id,
    );
    const indicatorCode = this.pickOptionalString(
      primarySdg?.indicator_code ?? primarySdg?.indicator_id,
    );

    if (section3) {
      report.section3 = {
        ...section3,
        primary_sdg: primarySdg
          ? {
              ...primarySdg,
              goal_number: goalNumber,
              target_id:
                primarySdg.target_id ||
                primarySdg.target_code ||
                targetCode ||
                '',
              indicator_id:
                primarySdg.indicator_id ||
                primarySdg.indicator_code ||
                indicatorCode ||
                '',
              target_code:
                targetCode ??
                primarySdg.target_code ??
                primarySdg.target_id ??
                '',
              indicator_code:
                indicatorCode ??
                primarySdg.indicator_code ??
                primarySdg.indicator_id ??
                '',
            }
          : section3.primary_sdg,
      } as unknown as StudentReport['section3'];
    } else {
      report.section3 = section3 as unknown as StudentReport['section3'];
    }

    report.primary_sdg_goal = goalNumber;
    report.primary_sdg_target = targetCode;
    report.primary_sdg_indicator = indicatorCode;
    report.contribution_intent_statement =
      section3?.contribution_intent_statement as string;

    // The wizard writes the SDG alignment statement (every registered + student-mapped goal); only
    // fill it in when the client sent none.
    if (
      report.contribution_intent_statement &&
      !String(report.section3?.summary_text ?? '').trim()
    ) {
      report.section3.summary_text = this.generateSDGStage1Summary(report);
    }
  }

  private getPublicReportApprovalContext(report: StudentReport) {
    const partners = Array.isArray(report.section7?.partners)
      ? report.section7.partners
      : [];
    const hasSectionPartner =
      report.section7?.has_partners === 'yes' ||
      report.section8?.partner_verification === true ||
      partners.some((partner) => this.hasMeaningfulObjectValue(partner));
    const hasOpportunityPartner =
      Boolean(report.opportunity?.requiresPartnerApproval) ||
      this.hasMeaningfulObjectValue(report.opportunity?.partner_organization);
    const hasNgo = partners.some((partner) => {
      const type = String(partner?.type || partner?.name || '').toLowerCase();
      return type.includes('ngo') || type.includes('non-government');
    });
    const hasPartner = Boolean(
      hasSectionPartner ||
      hasOpportunityPartner ||
      report.opportunity?.requiresPartnerApproval,
    );
    const requiresPartnerApproval =
      this.reportPartnerApprovalSettings.reportRequiresPartnerApprovalSync(
        report,
        (value) => this.hasMeaningfulObjectValue(value),
      );

    return {
      has_partner: hasPartner,
      has_ngo: hasNgo,
      requires_partner_approval: requiresPartnerApproval,
      partner_required: requiresPartnerApproval,
    };
  }

  /**
   * Single value for QR: absolute public page URL when FRONTEND_URL/APP_URL is set,
   * otherwise path-only `/impact/verify/{slug}` — resolve on the client with `new URL(impact_verify_url, NEXT_PUBLIC_APP_URL)`.
   */
  private buildImpactVerifyUrl(slug: string | null | undefined): string | null {
    return buildImpactVerifyUrlShared(slug, {
      frontendUrl:
        this.configService.get<string>('FRONTEND_URL') ||
        this.configService.get<string>('APP_URL'),
      impactVerifyPath: this.configService.get<string>('IMPACT_VERIFY_PATH'),
    });
  }

  /** QR URL + DB slug + display code for certificates (single source of truth). */
  reportVerificationPayload(report: StudentReport) {
    const slug = report.verificationPublicSlug?.trim() || null;
    return {
      public_id: report.publicId ?? null,
      verification_public_slug: slug,
      certificate_verification_code: formatCertificateVerificationCode(slug),
      impact_verify_url: this.buildImpactVerifyUrl(slug),
    };
  }

  /**
   * Hours that count toward the pre-submit bar. Faculty no longer has to approve each
   * attendance row before the student can submit; they approve the report from the flash
   * card afterwards. Rejected sessions still do not count.
   */
  private isAttendanceLogCountedForSubmitHours(
    log: Pick<AttendanceLog, 'approvalStatus'>,
  ): boolean {
    return attendanceLogCountsTowardHours(
      log as unknown as Record<string, unknown>,
    );
  }

  /**
   * Only the submitting team's seated members count toward the per-member hours check: another
   * team on the same opportunity, a pending/withdrawn applicant, or an unapproved seat must not
   * block (or be required for) this team's report.
   */
  private scopeRosterToSubmittingTeam(
    roster: Participation[],
    submitterStudentId?: string,
  ): Participation[] {
    const seated = roster.filter((p) =>
      this.participationAllowsReportStart(p.status),
    );
    if (!submitterStudentId) return seated;
    const mine = seated.find((p) => p.studentId === submitterStudentId);
    if (!mine) return seated;
    if (mine.teamId) return seated.filter((p) => p.teamId === mine.teamId);
    if (mine.applicationId) {
      return seated.filter((p) => p.applicationId === mine.applicationId);
    }
    // A solo participant is judged alone; legacy rows with no team/application link keep the
    // whole-roster behaviour rather than silently dropping teammates from the check.
    if (String(mine.participationMode || '').toLowerCase() === 'individual') {
      return [mine];
    }
    return seated;
  }

  private async computeServerVerifiedHours(
    projectId: string,
    extraProjectIds?: string[],
  ): Promise<{
    hoursByParticipationId: Map<string, number>;
    activeRoster: Participation[];
    totalVerifiedHours: number;
  }> {
    const projectKeys = [
      ...new Set(
        [projectId, ...(extraProjectIds || [])]
          .map((id) => String(id || '').trim())
          .filter(Boolean),
      ),
    ];
    if (projectKeys.length === 0) {
      return {
        hoursByParticipationId: new Map(),
        activeRoster: [],
        totalVerifiedHours: 0,
      };
    }
    const [roster, logs] = await Promise.all([
      this.participantRepository.find({
        where: projectKeys.map((id) => ({ projectId: id })),
      }),
      this.attendanceLogsRepository.find({
        where: projectKeys.map((id) => ({ projectId: id })),
      }),
    ]);
    const activeRoster = roster.filter((p) => p.status !== 'rejected');
    // Hours belong to the person: a duplicate / leftover seat of the same student on the same team is
    // folded into their canonical seat, so a ghost seat never reads as "0 hours".
    const seatGroups = groupSiblingSeats(activeRoster);
    const canonicalSeatId = (seatId: string) =>
      seatGroups.get(seatId)?.canonical.id ?? seatId;
    const rosterById = new Set(activeRoster.map((p) => p.id));
    const rosterIdByStudentId = new Map(
      activeRoster
        .filter((p) => p.studentId)
        .map((p) => [p.studentId, canonicalSeatId(p.id)] as const),
    );
    const hoursByParticipationId = new Map<string, number>();
    let totalVerifiedHours = 0;
    for (const log of logs) {
      if (!this.isAttendanceLogCountedForSubmitHours(log)) continue;
      const hours = hoursFromAttendanceLog(
        log as unknown as Record<string, unknown>,
      );
      if (!(hours > 0)) continue;
      const rawOwner = String(log.participantId || '');
      const ownerId = rosterById.has(rawOwner)
        ? canonicalSeatId(rawOwner)
        : rosterIdByStudentId.get(rawOwner) || rawOwner;
      hoursByParticipationId.set(
        ownerId,
        (hoursByParticipationId.get(ownerId) || 0) + hours,
      );
      totalVerifiedHours += hours;
    }
    return { hoursByParticipationId, activeRoster, totalVerifiedHours };
  }

  /**
   * Throws if any active team member hasn't individually logged their own required hours.
   * Hours cannot be pooled from one member to cover another. Faculty attendance approval
   * happens with the flash card after the report is submitted, not before.
   */
  private async assertEveryTeamMemberMetRequiredHours(
    projectId: string,
    requiredHoursPerStudent: number,
    submitterStudentId?: string,
    extraProjectIds?: string[],
  ): Promise<void> {
    if (!(requiredHoursPerStudent > 0)) return;
    const { hoursByParticipationId, activeRoster: wholeRoster } =
      await this.computeServerVerifiedHours(projectId, extraProjectIds);
    const scopedRoster = this.scopeRosterToSubmittingTeam(
      wholeRoster,
      submitterStudentId,
    );
    // One check per person: sibling seats were folded into the canonical seat above.
    const groups = groupSiblingSeats(wholeRoster);
    const activeRoster = scopedRoster.filter(
      (p) => (groups.get(p.id)?.canonical.id ?? p.id) === p.id,
    );
    if (activeRoster.length === 0) return;
    const shortfalls = activeRoster.filter(
      (p) =>
        (hoursByParticipationId.get(p.id) || 0) + 1e-9 <
        requiredHoursPerStudent,
    );
    if (shortfalls.length > 0) {
      throw new BadRequestException({
        message:
          shortfalls.length === activeRoster.length
            ? 'Required engagement hours must be met to submit this report.'
            : 'Every team member must individually meet the required hours — hours cannot be pooled from one member to cover another.',
        validation_issues: shortfalls.map((p) => ({
          section: 1,
          field: 'metrics.individual_hours',
          message: `${p.fullName || 'A team member'} has not yet met the required hours.`,
        })),
      });
    }
  }

  /** Aligns legacy DB values with student UI / frontend lifecycle names. */
  private toPublicReportStatus(
    raw: string | null | undefined,
    opportunity?: Opportunity | null,
  ): string {
    if (raw === 'continue') return 'draft';
    const st = String(raw || '').toLowerCase();
    if (isPrivateCandidateOpportunity(opportunity)) {
      if (st === 'payment_pending' || st === 'submitted')
        return 'pending_payment';
      return raw ?? 'draft';
    }
    // University reporting fee is paused (Dr Moeed). Leftover fee-hold rows read as submitted.
    if (
      st === 'payment_pending' ||
      st === 'pending_payment' ||
      st === 'payment_under_review'
    ) {
      return 'submitted';
    }
    return raw ?? 'draft';
  }

  /** Statuses where draft saves must not rewind lifecycle (rejected/revision are editable). */
  private lockedReportStatusesForStudentWrite(): Set<string> {
    return new Set([
      'submitted',
      'partner_verified',
      'payment_pending',
      'pending_payment',
      'payment_under_review',
      'verified',
      'paid',
      'rejected',
    ]);
  }

  private shouldKeepStudentLifecycleStatus(
    report: Pick<StudentReport, 'status' | 'reportSubmittedAt'>,
  ): boolean {
    if (report.reportSubmittedAt) return true;
    return this.lockedReportStatusesForStudentWrite().has(
      String(report.status || '').toLowerCase(),
    );
  }

  private async findExistingStudentReport(
    studentId: string,
    opportunityId: string,
  ): Promise<StudentReport | null> {
    const key = String(opportunityId || '').trim();
    if (!key) return null;
    const where = [
      { studentId, opportunityId: key },
      { studentId, project_id: key },
    ];
    if (typeof this.studentReportsRepository.find === 'function') {
      const rows = await this.studentReportsRepository.find({
        where,
        order: { createdAt: 'DESC' },
      });
      if (Array.isArray(rows) && rows.length > 0) {
        const seen = new Set<string>();
        const unique = rows.filter((row) => {
          if (!row?.id || seen.has(row.id)) return false;
          seen.add(row.id);
          return true;
        });
        if (unique.length) return this.pickPreferredTeamReportRow(unique);
      }
    }
    return this.studentReportsRepository.findOne({ where });
  }

  private isFacultyRevisionRequested(facultyStatus?: string | null): boolean {
    const fac = String(facultyStatus || '').toLowerCase();
    return (
      fac === 'revision_requested' ||
      fac === 'revisions_requested' ||
      fac === 'changes_requested'
    );
  }

  private isReportRejectedForRevision(
    report: Pick<
      StudentReport,
      'status' | 'admin_status' | 'partner_status' | 'faculty_status'
    >,
  ): boolean {
    const st = String(report.status || '').toLowerCase();
    const adm = String(report.admin_status || '').toLowerCase();
    const partner = String(report.partner_status || '').toLowerCase();
    const fac = String(report.faculty_status || '').toLowerCase();
    if (this.isFacultyRevisionRequested(fac) || st === 'revision') return true;
    if (fac === 'rejected' || st === 'rejected') return false;
    return adm === 'rejected' || partner === 'rejected';
  }

  /** Student may edit when in draft/revision or when an approver returned the report for fixes. */
  private isReportEditableForStudent(
    report: Pick<
      StudentReport,
      'status' | 'admin_status' | 'partner_status' | 'faculty_status'
    >,
  ): boolean {
    if (this.isReportRejectedForRevision(report)) return true;
    const st = String(report.status || '').toLowerCase();
    return st === 'draft' || st === 'continue' || st === '';
  }

  /**
   * Legacy rows may have admin_status=rejected while status stayed submitted; expose revision to the UI.
   * Faculty "request revision" is editable. Faculty "rejected" ends the report (diagram step 7).
   */
  private resolveStudentFacingReportStatus(
    rawReportStatus: string | null | undefined,
    adminStatus?: string | null,
    partnerStatus?: string | null,
    facultyStatus?: string | null,
    opportunity?: Opportunity | null,
  ): string {
    const raw = String(rawReportStatus || '').toLowerCase();
    const adm = String(adminStatus || '').toLowerCase();
    const partner = String(partnerStatus || '').toLowerCase();
    const fac = String(facultyStatus || '').toLowerCase();
    if (this.isFacultyRevisionRequested(fac) || raw === 'revision') {
      return 'revision';
    }
    if (raw === 'rejected' || fac === 'rejected') return 'rejected';
    if (
      (adm === 'rejected' || partner === 'rejected') &&
      (raw === 'submitted' ||
        raw === 'partner_verified' ||
        raw === 'paid' ||
        raw === 'payment_pending' ||
        raw === 'pending_payment')
    ) {
      return 'revision';
    }
    return this.toPublicReportStatus(rawReportStatus, opportunity);
  }

  /** Reporting fee approved (manual payment row or terminal paid statuses). */
  private async isReportFeeClearedForApprovals(
    report: StudentReport,
  ): Promise<boolean> {
    const st = String(report.status || '').toLowerCase();
    if (['paid', 'partner_verified', 'verified'].includes(st)) return true;
    const latest = await this.findLatestManualPayment(
      report.studentId,
      report.opportunityId || report.project_id,
    );
    return latest?.status === PaymentStatus.APPROVED;
  }

  private async assertReportFeeClearedBeforeApproval(
    report: StudentReport,
  ): Promise<void> {
    if (!isPrivateCandidateOpportunity(report.opportunity)) return;
    if (await this.isReportFeeClearedForApprovals(report)) return;
    throw new BadRequestException(
      'Reporting fee must be submitted and approved before CIEL PK can review this private-candidate report.',
    );
  }

  /**
   * University-supervised reports go to Faculty after submit (fee paused pending Dr Moeed).
   * Private-candidate reports still hold for the reporting-fee gateway, then CIEL PK.
   */
  private applyStatusAfterStudentSubmit(
    report: StudentReport,
    opportunity?: Opportunity | null,
  ): void {
    const opp = opportunity ?? report.opportunity ?? null;
    report.status = isPrivateCandidateOpportunity(opp)
      ? 'payment_pending'
      : 'submitted';
  }

  private async syncReportProjectKeys(report: StudentReport): Promise<void> {
    const oppId = report.opportunityId?.trim() || '';
    const projId = report.project_id?.trim() || '';

    if (oppId && !projId) {
      report.project_id = oppId;
      return;
    }

    if (!oppId && projId && this.looksLikeUuid(projId)) {
      const opp = await this.opportunitiesRepository.findOne({
        where: { id: projId },
      });
      if (opp) {
        report.opportunityId = opp.id;
        report.project_id = opp.id;
      }
      return;
    }

    if (oppId && projId && oppId !== projId) {
      report.project_id = oppId;
    }
  }

  private resolveLinkedOpportunity(
    report: StudentReport,
    opportunityByProjectId?: Map<string, Opportunity>,
  ): Opportunity | null | undefined {
    if (report.opportunity) return report.opportunity;
    const projectKey = report.project_id?.trim();
    if (!projectKey || !opportunityByProjectId) return report.opportunity;
    return opportunityByProjectId.get(projectKey) ?? report.opportunity;
  }

  private async loadOpportunitiesForReports(
    reports: StudentReport[],
  ): Promise<Map<string, Opportunity>> {
    const ids = new Set<string>();
    for (const report of reports) {
      if (report.opportunity) continue;
      const projectKey = report.project_id?.trim();
      if (projectKey && this.looksLikeUuid(projectKey)) {
        ids.add(projectKey);
      }
    }
    if (ids.size === 0) return new Map();

    const opportunities = await this.opportunitiesRepository.find({
      where: { id: In([...ids]) },
      relations: ['organization'],
    });
    return new Map(opportunities.map((opp) => [opp.id, opp]));
  }

  private resolveReportProjectKeyForMerge(
    report: Pick<StudentReport, 'opportunityId' | 'project_id'>,
  ): string {
    const key = (report.opportunityId || report.project_id || '').trim();
    return this.looksLikeUuid(key) ? key.toLowerCase() : key;
  }

  private isReportSafeToRemoveInAdminMerge(report: StudentReport): boolean {
    const st = String(report.status || '')
      .trim()
      .toLowerCase();
    const adm = String(report.admin_status || '')
      .trim()
      .toLowerCase();
    if (st === 'verified' || st === 'paid') return false;
    if (adm === 'approved') return false;
    return true;
  }

  private shallowMergeReportFields(
    keeper: StudentReport,
    donors: StudentReport[],
  ): void {
    const jsonKeys = [
      'section1',
      'section2',
      'section3',
      'section4',
      'section5',
      'section6',
      'section7',
      'section8',
      'section9',
      'section10',
      'section11',
    ] as const;
    for (const donor of donors) {
      for (const key of jsonKeys) {
        const current = keeper[key];
        const incoming = donor[key];
        if (current == null && incoming != null) {
          Object.assign(keeper, { [key]: incoming });
        }
      }
      if (
        !keeper.summary_text_generated?.trim() &&
        donor.summary_text_generated?.trim()
      ) {
        keeper.summary_text_generated = donor.summary_text_generated;
      }
    }
  }

  /**
   * Admin Student Reports: merge duplicate rows for the same project into one keeper report.
   */
  async adminMergeReports(dto: {
    report_ids: string[];
    keep_report_id: string;
  }) {
    const reportIds = [
      ...new Set(dto.report_ids.map((id) => id.trim()).filter(Boolean)),
    ];
    const keepId = dto.keep_report_id.trim();

    if (reportIds.length < 2) {
      throw new BadRequestException('Select at least two reports to merge.');
    }
    if (!reportIds.includes(keepId)) {
      throw new BadRequestException(
        'keep_report_id must be included in report_ids.',
      );
    }

    const reports = await this.studentReportsRepository.find({
      where: { id: In(reportIds) },
      relations: ['student', 'opportunity'],
    });

    if (reports.length !== reportIds.length) {
      const found = new Set(reports.map((r) => r.id));
      const missing = reportIds.filter((id) => !found.has(id));
      throw new BadRequestException(`Report not found: ${missing.join(', ')}`);
    }

    const projectKeys = new Set(
      reports
        .map((r) => this.resolveReportProjectKeyForMerge(r))
        .filter(Boolean),
    );
    if (projectKeys.size !== 1) {
      throw new BadRequestException(
        'All selected reports must belong to the same project / opportunity.',
      );
    }
    const projectKey = [...projectKeys][0];

    const keeper = reports.find((r) => r.id === keepId);
    if (!keeper) {
      throw new BadRequestException('Keeper report not found.');
    }

    const donors = reports.filter((r) => r.id !== keepId);
    const unsafe = donors.filter(
      (r) => !this.isReportSafeToRemoveInAdminMerge(r),
    );
    if (unsafe.length) {
      throw new BadRequestException(
        'Cannot merge: a duplicate report is verified, paid, or admin-approved. Keep that row instead or resolve manually.',
      );
    }

    this.shallowMergeReportFields(keeper, donors);

    await this.studentReportsRepository.manager.transaction(async (em) => {
      const reportRepo = em.getRepository(StudentReport);
      const paymentRepo = em.getRepository(Payment);

      await reportRepo.save(keeper);

      for (const donor of donors) {
        if (donor.studentId && donor.studentId !== keeper.studentId) {
          await paymentRepo.update(
            { projectId: projectKey, studentId: donor.studentId },
            { studentId: keeper.studentId },
          );
        }
        await reportRepo.remove(donor);
      }
    });

    const refreshed = await this.studentReportsRepository.findOne({
      where: { id: keepId },
      relations: ['student', 'opportunity', 'opportunity.organization'],
    });

    const opportunityByProjectId = refreshed
      ? await this.loadOpportunitiesForReports([refreshed])
      : new Map<string, Opportunity>();

    return {
      success: true,
      message: `Merged ${donors.length} duplicate report(s) into the selected keeper.`,
      kept_report_id: keepId,
      removed_report_ids: donors.map((d) => d.id),
      data: refreshed
        ? this.mapReportListing(refreshed, opportunityByProjectId)
        : null,
    };
  }

  private collectStringsDeep(value: unknown, acc: string[]) {
    if (value == null) return;
    if (typeof value === 'string') {
      acc.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v) => this.collectStringsDeep(v, acc));
      return;
    }
    if (typeof value === 'object') {
      for (const v of Object.values(value as Record<string, unknown>)) {
        this.collectStringsDeep(v, acc);
      }
    }
  }

  private collectHttpsUrls(value: unknown): string[] {
    const strings: string[] = [];
    this.collectStringsDeep(value, strings);
    return strings.filter((s) => /^https?:\/\//i.test(s));
  }

  /** Same URL-sniffing heuristic as the student impact-history endpoint — kept local to this
   * service to avoid a cross-module dependency on StudentsService. */
  /** Real Certificate / official dossier / Impact Package links for My Impact Wall.
   * Section11Summary.tsx auto-opens those views from `?view=`. Do not scan uploaded evidence
   * files for a URL that happens to contain "certificat" or end in ".pdf". */
  private buildStudentReportViewUrl(
    report: StudentReport,
    view: StudentReportPageView,
  ): string | null {
    return buildStudentReportPageUrl(
      report.opportunityId || report.project_id,
      view,
      this.configService.get<string>('FRONTEND_URL') ||
        this.configService.get<string>('APP_URL') ||
        '',
    );
  }

  private mapReportListing(
    report: StudentReport,
    opportunityByProjectId?: Map<string, Opportunity>,
  ) {
    const section3 = report.section3 as Section3Like;
    const section4 = report.section4 as Section4Like;
    const sdgs = (section3?.sdgs ??
      section3?.secondary_sdgs ??
      []) as unknown[];
    const opportunity = this.resolveLinkedOpportunity(
      report,
      opportunityByProjectId,
    );
    const flashHours = resolveReportDisplayHours(report.section1);

    return {
      id: report.id,
      student_id: report.studentId,
      opportunity_id: report.opportunityId ?? null,
      project_id: report.project_id ?? null,
      student_name: report.student?.name || 'Unknown',
      student_email: report.student?.email || 'Unknown',
      // Lets the student's "remind faculty" button address the actual reviewer instead of an
      // empty mailto: — null when the faculty relation isn't loaded on this row's fetch path.
      faculty_name: report.faculty?.name || null,
      faculty_email: report.faculty?.email || null,
      project_title: opportunity?.title || report.project_id,
      organization_id:
        opportunity?.organizationId ?? opportunity?.organization?.id ?? null,
      organization_name: trackingOrganizationName(opportunity) || 'N/A',
      // The impact-wall / portfolio flashcards read `university` and `story`; without them every
      // verified card fell back to the partner org name and a canned "Approved Community Service
      // report…" sentence instead of the student's own project summary. Resolved exactly the way
      // CommunityAwardService.toCard() already does, minus the AI-written summary_text_generated.
      university:
        report.section1?.team_lead?.university ||
        report.student?.university ||
        report.student?.institution ||
        null,
      story:
        String(
          (report.section2 as StudentReport['section2'] | null)?.summary_text ||
            (report.section2 as StudentReport['section2'] | null)
              ?.problem_statement ||
            '',
        ).trim() || null,
      status: this.toPublicReportStatus(report.status, opportunity),
      partner_status: report.partner_status,
      admin_status: report.admin_status,
      admin_feedback: report.admin_feedback ?? null,
      feedback: this.buildStudentReportFeedback(report),
      is_editable: this.isReportEditableForStudent(report),
      submission_date: report.submission_date,
      submitted_at:
        report.reportSubmittedAt ?? report.submission_date ?? report.createdAt,
      report_submitted_at: report.reportSubmittedAt,
      partner_approved_at: report.partnerApprovedAt,
      admin_approved_at: report.adminApprovedAt,
      hours: flashHours,
      section1: {
        metrics: {
          total_verified_hours:
            flashHours || report.section1?.metrics?.total_verified_hours || 0,
        },
      },
      section3: {
        sdgs,
      },
      section4: {
        project_summary: {
          distinct_total_beneficiaries:
            distinctBeneficiariesFromSection4(section4),
        },
      },
      // Student's own self-rated reflection competencies (not AI-scored — safe to always
      // return, unlike ciiV45 below, which needs admin-lock redaction).
      section9: {
        competency_scores: report.section9?.competency_scores ?? null,
      },
      // Same rule the approval-workflow gate uses (isReportPartnerStepSatisfied): a report with
      // no partner requirement carries partner_status 'not_applicable'/'not_required', not
      // 'approved' — a flashcard checklist that only accepted 'approved' would wrongly show
      // "partner not verified" on a fully live, no-partner-needed record.
      partner_verified: isReportPartnerStepSatisfied(report.partner_status),
      required_hours: requiredHoursPerStudentFromOpportunity(opportunity),
      sdgs,
      faculty_status: report.faculty_status,
      faculty_remarks: report.faculty_remarks ?? null,
      last_edited_at: report.updatedAt,
      last_edited_by:
        (report.section1?.team_lead &&
          (report.section1.team_lead.fullName ||
            report.section1.team_lead.name)) ||
        report.student?.name ||
        null,
      private_candidate: isPrivateCandidateOpportunity(opportunity),
      review_route: reviewRouteForOpportunity(opportunity),
      awardBadges: report.awardBadges ?? [],
      awardBadgeHistory: report.awardBadgeHistory ?? [],
      cii_score: resolveDisplayCii(report),
      // Raw CII v4.5 — redacted for the student's own listing via
      // redactCiiV45ListingForStudent below, same rule as the detail read path
      // (redactCiiV45ForExternalViewer). Faculty/admin/partner/university listings call this
      // method directly and keep the full record, same as cii_score above.
      ciiV45: report.ciiV45 ?? null,
      ciiV45Lock: report.ciiV45Lock ?? null,
      independentAiAnalyses: report.independentAiAnalyses ?? null,
      review_package: report.review_package ?? null,
      ...computeReportProgress(report),
      ...this.computeCommunityAwardTotal(report),
      ...this.reportVerificationPayload(report),
      actions: {
        certificate_url: this.buildStudentReportViewUrl(report, 'certificate'),
        pdf_url: this.buildStudentReportViewUrl(report, 'print'),
        report_url: this.buildStudentReportViewUrl(report, 'report'),
        v17_url: this.buildStudentReportViewUrl(report, 'report'),
        evidence_url: this.buildStudentReportViewUrl(report, 'evidence'),
        flash_url: this.buildStudentReportViewUrl(report, 'flash'),
        package_url: this.buildStudentReportViewUrl(report, 'package'),
      },
      created_at: report.createdAt,
    };
  }

  /**
   * Certificate / official print stay hidden until CIEL PK Admin has accepted the report.
   * The numeric CII chip, award total and level stay visible on the student's listing/flashcard.
   */
  private redactUnapprovedAiScoreForStudent<
    T extends {
      status?: string | null;
      faculty_status?: string | null;
      admin_status?: string | null;
      cii_score?: number | null;
      total?: number;
      level?: CommunityServiceLevel | null;
      actions?: {
        certificate_url?: string | null;
        pdf_url?: string | null;
        report_url?: string | null;
        v17_url?: string | null;
        evidence_url?: string | null;
      };
    },
  >(row: T): T {
    if (
      isCommunityAwardMedalReport({
        status: row.status,
        faculty_status: row.faculty_status,
        admin_status: row.admin_status,
      })
    ) {
      return row;
    }
    // Certificate + official print dossier stay hidden until the record is live. Keep
    // report_url / v17_url and the CII score/level already on the listing row.
    return {
      ...row,
      actions: row.actions
        ? { ...row.actions, certificate_url: null, pdf_url: null }
        : row.actions,
    } as T;
  }

  /** Same redaction rule as redactCiiV45ForExternalViewer (detail path), reused here for the
   * student's own report listing (`GET /student/reports`) — mapReportListing now carries raw
   * `ciiV45`/`ciiV45Lock`, so the listing endpoint must strip it exactly like the detail endpoint
   * already does, not just the legacy `cii_score` (see redactUnapprovedAiScoreForStudent above). */
  private static redactCiiV45ListingForStudent<
    T extends { ciiV45?: unknown; ciiV45Lock?: unknown },
  >(row: T): T {
    const wrapped = StudentReportsService.redactCiiV45ForExternalViewer({
      data: row as Record<string, unknown>,
    });
    return StudentReportsService.withholdAnalysisUntilAdminApproved(
      wrapped.data as T,
    );
  }

  /** Faculty (read-only) get the analysis report only after CIEL PK Admin has accepted the report.
   * CII internals are redacted the same way as student/partner/university detail reads. */
  static withholdAnalysisForFacultyUntilApproved<
    T extends { data?: Record<string, any> },
  >(response: T): T {
    if (!response?.data) return response;
    const redacted =
      StudentReportsService.redactCiiV45ForExternalViewer(response);
    if (!redacted.data) return redacted;
    return {
      ...redacted,
      data: StudentReportsService.withholdAnalysisUntilAdminApproved(
        redacted.data,
      ),
    };
  }

  /** Independent re-run analyses stay hidden until CIEL PK Admin has accepted the report.
   * Redacted CII score/badge already on the row stay visible for flashcards. */
  private static withholdAnalysisUntilAdminApproved<
    T extends Record<string, any>,
  >(row: T): T {
    const flags = row as {
      status?: string | null;
      faculty_status?: string | null;
      admin_status?: string | null;
    };
    if (
      isCommunityAwardMedalReport({
        status: flags.status,
        faculty_status: flags.faculty_status,
        admin_status: flags.admin_status,
      })
    ) {
      return row;
    }
    return { ...row, independentAiAnalyses: null };
  }

  /** Same 0-100 total + standing Level badge every faculty/partner/admin community-award view
   * already computes via CommunityAwardService.toCard() — reuses the identical pure scoring
   * functions (not the service itself, to avoid a cross-module DI dependency) so the student's own
   * wall shows the exact same total/level, never a second, drifting computation. */
  private computeCommunityAwardTotal(report: StudentReport): {
    total: number;
    level: ReturnType<typeof communityServiceLevel>;
  } {
    const scored = scoreCommunityAward(communityAwardInputsFromReport(report));
    return { total: scored.total, level: communityServiceLevel(scored.total) };
  }

  private buildStudentReportFeedback(report: StudentReport): string | null {
    const fac = String(report.faculty_status || '').toLowerCase();
    const st = String(report.status || '').toLowerCase();
    const facultyDecisionOpen =
      fac.includes('revision') ||
      fac === 'rejected' ||
      st === 'revision' ||
      st === 'rejected';
    if (facultyDecisionOpen) {
      const faculty = report.faculty_remarks?.trim();
      if (faculty) return faculty;
    }
    const direct = report.admin_feedback?.trim();
    if (direct) return direct;
    const section11 = report.section11 as
      | Record<string, unknown>
      | null
      | undefined;
    const meta = section11?.audit_meta;
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const studentFeedback = (meta as { student_feedback?: unknown })
        .student_feedback;
      if (typeof studentFeedback === 'string' && studentFeedback.trim()) {
        return studentFeedback.trim();
      }
    }
    return null;
  }

  private isPartnerReviewerRole(role: string | null | undefined): boolean {
    // 'university' was missing here even though PartnersController's class-level @Roles has
    // always accepted UserRole.UNIVERSITY on this exact route — the omission meant a University
    // caller fell through every isPartnerReviewer branch below untouched, silently skipping both
    // the organization-ownership check and the "Faculty is the sole final report approver" gate,
    // and (for 'unlock') skipping the admin-only guard entirely.
    return [
      'partner',
      'ngo',
      'corporate',
      'organization_admin',
      'university',
    ].includes(role ?? '');
  }

  private looksLikeUuid(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value.trim(),
    );
  }

  /** Team projects store one report row under the canonical team lead's `studentId`. */
  private async resolveTeamReportOwnerStudentId(
    submitterId: string,
    opportunityId: string,
  ): Promise<string> {
    const mine = await this.participantRepository.findOne({
      where: { studentId: submitterId, projectId: opportunityId.trim() },
    });
    if (!mine || mine.participationMode !== 'team') {
      return submitterId;
    }
    const canonicalId = await findCanonicalTeamLeadStudentId(
      this.participantRepository,
      opportunityId,
      {
        teamId: mine.teamId,
        applicationId: mine.applicationId,
      },
    );
    return canonicalId ?? submitterId;
  }

  /** Team projects: teammates may read the canonical report row owned by `team lead` (`studentId`). */
  private async participantMayAccessReport(
    viewerStudentId: string,
    report: StudentReport,
  ): Promise<boolean> {
    if (!viewerStudentId || !report.studentId) {
      return false;
    }
    if (report.studentId === viewerStudentId) {
      return true;
    }
    const projKey = report.opportunityId || report.project_id;
    if (!projKey || !this.looksLikeUuid(String(projKey).trim())) {
      return false;
    }
    const projectId = String(projKey).trim();
    const mine = await findPreferredProjectEnrollment(
      this.participantRepository,
      viewerStudentId,
      projectId,
    );
    if (!mine) {
      return false;
    }

    // Prefer same-team roster when the viewer looks like a team seat.
    if (enrollmentLooksLikeTeam(mine)) {
      const roster = await loadSameTeamParticipations(
        this.participantRepository,
        projectId,
        mine,
      );
      if (roster.some((row) => row.studentId === report.studentId)) {
        return true;
      }
      const leadId = await resolveCanonicalLeadStudentIdForViewer(
        this.participantRepository,
        projectId,
        mine,
      );
      if (leadId && leadId === report.studentId) {
        return true;
      }
    }

    // Leftover individual seats (or mis-tagged mode) on the same project: still allow
    // reading when the report owner is enrolled on this project — shared team report.
    const owner = await findPreferredProjectEnrollment(
      this.participantRepository,
      report.studentId,
      projectId,
    );
    if (!owner) {
      return false;
    }
    const myTeam = (mine.teamId || '').trim();
    const ownerTeam = (owner.teamId || '').trim();
    if (myTeam && ownerTeam) {
      return myTeam === ownerTeam;
    }
    const myApp = (mine.applicationId || '').trim();
    const ownerApp = (owner.applicationId || '').trim();
    if (myApp && ownerApp) {
      return myApp === ownerApp;
    }
    // Same project enrollment + report owned by a team lead on that project. Without team /
    // application ids that is only unambiguous on a single-team project; on a multi-team one it
    // would open another team's report to every enrollee.
    if (!(owner.isTeamLead === true || enrollmentLooksLikeTeam(owner))) {
      return false;
    }
    const projectSeats = await this.participantRepository.find({
      where: { projectId },
    });
    return !this.rosterSpansSeveralTeams(
      projectSeats as unknown as Record<string, unknown>[],
    );
  }

  /**
   * OTP team seats are often saved with email before `studentId` is linked.
   * Claim those rows for the signed-in account so deep-link report GET and shared-read work
   * without requiring a prior My Reports / dashboard visit.
   */
  private async claimUnlinkedParticipationsByEmail(
    studentId: string,
  ): Promise<Participation[]> {
    const claimed: Participation[] = [];
    const viewer = await this.usersRepository.findOne({
      where: { id: studentId },
      select: ['id', 'email'],
    });
    const emailNorm = (viewer?.email || '').trim().toLowerCase();
    if (
      !emailNorm ||
      typeof this.participantRepository.createQueryBuilder !== 'function'
    ) {
      return claimed;
    }
    const byEmail = await this.participantRepository
      .createQueryBuilder('p')
      .where("LOWER(TRIM(COALESCE(p.email, ''))) = :emailNorm", { emailNorm })
      .getMany();
    for (const row of byEmail) {
      if (row.studentId && row.studentId !== studentId) {
        continue;
      }
      if (!row.studentId) {
        row.studentId = studentId;
        await this.participantRepository.save(row);
      }
      claimed.push(row);
    }
    return claimed;
  }

  /**
   * One canonical student_reports row per team project: readers who are teammates resolve the team lead row.
   * Attendance/logs are still keyed to `viewerStudentId`.
   */
  private async resolveReportRecordForParticipantRead(
    viewerStudentId: string,
    projectKey: string,
  ): Promise<{ report: StudentReport | null; attendanceStudentId: string }> {
    const key = projectKey.trim();
    if (!this.looksLikeUuid(key)) {
      return { report: null, attendanceStudentId: viewerStudentId };
    }

    await this.claimUnlinkedParticipationsByEmail(viewerStudentId);

    const mine = await findPreferredProjectEnrollment(
      this.participantRepository,
      viewerStudentId,
      key,
    );

    const fetchLatestRow = async (sid: string) => {
      const where = [
        { studentId: sid, opportunityId: key },
        { studentId: sid, project_id: key },
      ];
      const relations = ['student', 'opportunity', 'opportunity.organization'];
      if (typeof this.studentReportsRepository.find === 'function') {
        const rows = await this.studentReportsRepository.find({
          where,
          relations,
        });
        if (Array.isArray(rows) && rows.length > 0) {
          const seen = new Set<string>();
          const unique = rows.filter((row) => {
            if (!row?.id || seen.has(row.id)) return false;
            seen.add(row.id);
            return true;
          });
          if (unique.length) return this.pickPreferredTeamReportRow(unique);
        }
      }
      return this.studentReportsRepository.findOne({ where, relations });
    };

    // Always try the shared team report when the viewer has any enrollment on the project.
    // Do not require enrollmentLooksLikeTeam — mis-tagged individual seats still need the lead's
    // filled sections 2–11 (attendance stays keyed to the viewer).
    if (mine) {
      const shared = await this.findSharedTeamReportForViewer(
        viewerStudentId,
        key,
        mine,
        fetchLatestRow,
      );
      if (shared) {
        return { report: shared, attendanceStudentId: viewerStudentId };
      }

      // Project-wide fallback: any report on this opportunity the viewer may access.
      const relations = ['student', 'opportunity', 'opportunity.organization'];
      if (typeof this.studentReportsRepository.find === 'function') {
        const onProject = await this.studentReportsRepository.find({
          where: [{ opportunityId: key }, { project_id: key }],
          relations,
        });
        if (Array.isArray(onProject) && onProject.length) {
          const seen = new Set<string>();
          const unique = onProject.filter((row) => {
            if (!row?.id || seen.has(row.id)) return false;
            seen.add(row.id);
            return true;
          });
          const accessible: StudentReport[] = [];
          for (const row of unique) {
            if (await this.participantMayAccessReport(viewerStudentId, row)) {
              accessible.push(row);
            }
          }
          if (accessible.length) {
            return {
              report: this.pickPreferredTeamReportRow(accessible),
              attendanceStudentId: viewerStudentId,
            };
          }
        }
      }
    }

    const own = await fetchLatestRow(viewerStudentId);
    return { report: own, attendanceStudentId: viewerStudentId };
  }

  /**
   * Prefer the team-lead row (whatever they wrote in sections 2–11) over a teammate's
   * empty/orphan draft, including 5-person teams and members whose mode is still individual.
   */
  private async findSharedTeamReportForViewer(
    viewerStudentId: string,
    projectKey: string,
    mine: Participation,
    fetchLatestRow: (sid: string) => Promise<StudentReport | null>,
  ): Promise<StudentReport | null> {
    const leadId = await resolveCanonicalLeadStudentIdForViewer(
      this.participantRepository,
      projectKey,
      mine,
    );
    const roster = await loadSameTeamParticipations(
      this.participantRepository,
      projectKey,
      mine,
    );
    const studentIds = [
      ...new Set(
        [leadId, ...roster.map((row) => row.studentId)].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    ];

    const relations = ['student', 'opportunity', 'opportunity.organization'];
    if (
      studentIds.length &&
      typeof this.studentReportsRepository.find === 'function'
    ) {
      const rows = await this.studentReportsRepository.find({
        where: [
          { opportunityId: projectKey, studentId: In(studentIds) },
          { project_id: projectKey, studentId: In(studentIds) },
        ],
        relations,
      });
      if (Array.isArray(rows) && rows.length > 0) {
        const seen = new Set<string>();
        const unique = rows.filter((row) => {
          if (!row?.id || seen.has(row.id)) return false;
          seen.add(row.id);
          return true;
        });
        if (leadId) {
          const leadRows = unique.filter((row) => row.studentId === leadId);
          if (leadRows.length) {
            return this.pickPreferredTeamReportRow(leadRows);
          }
        }
        const others = unique.filter(
          (row) => row.studentId !== viewerStudentId,
        );
        if (others.length) {
          return this.pickPreferredTeamReportRow(others);
        }
      }
    }

    if (leadId && leadId !== viewerStudentId) {
      return fetchLatestRow(leadId);
    }
    return null;
  }

  private reportProjectKey(report: StudentReport): string {
    return (report.opportunityId || report.project_id || '').trim();
  }

  private participationScopeKey(
    projectId: string,
    participation: Participation,
  ): string {
    const teamId = (participation.teamId || '').trim();
    const applicationId = (participation.applicationId || '').trim();
    const studentId = (participation.studentId || '').trim();

    if (teamId) {
      return `team:${projectId}:${teamId}`;
    }
    if (participation.participationMode === 'team' && studentId) {
      return `lead:${projectId}:${studentId}`;
    }
    if (applicationId && studentId) {
      return `app:${projectId}:${applicationId}:${studentId}`;
    }
    return `individual:${projectId}:${studentId}`;
  }

  private async resolveCanonicalTeamLeadStudentIdForScope(
    projectKey: string,
    participation: Participation,
  ): Promise<string | null> {
    const teamId = (participation.teamId || '').trim();
    const applicationId = (participation.applicationId || '').trim();
    if (!teamId && !applicationId) {
      if (participation.isTeamLead && participation.studentId) {
        return participation.studentId;
      }
    }
    return findCanonicalTeamLeadStudentId(
      this.participantRepository,
      projectKey,
      {
        teamId: participation.teamId,
        applicationId: participation.applicationId,
      },
    );
  }

  private async resolveCanonicalLeadForScopeKey(
    scopeKey: string,
  ): Promise<string | null> {
    const parts = scopeKey.split(':');
    const kind = parts[0];
    if (kind === 'lead') {
      return parts[2] || null;
    }
    if (kind === 'app') {
      return parts[3] || null;
    }
    if (kind === 'team') {
      const projectKey = parts[1];
      const teamId = parts[2] || null;
      return findCanonicalTeamLeadStudentId(
        this.participantRepository,
        projectKey,
        { teamId, applicationId: null },
      );
    }
    return null;
  }

  /** Team roster for admin listing — scoped to one team, never the whole project. */
  private async loadParticipationRosterForListing(
    studentId: string,
    projectId: string,
  ): Promise<Participation[]> {
    const participation = await this.participantRepository.findOne({
      where: { studentId, projectId },
      relations: ['student'],
    });
    if (!participation) {
      return [];
    }

    const teamId = (participation.teamId || '').trim();
    if (teamId) {
      return this.participantRepository.find({
        where: { projectId, teamId },
        relations: ['student'],
        order: { createdAt: 'ASC' },
      });
    }

    if (participation.participationMode !== 'team') {
      return [participation];
    }

    const applicationId = (participation.applicationId || '').trim();
    if (applicationId) {
      const byApplication = await this.participantRepository.find({
        where: { projectId, applicationId },
        relations: ['student'],
        order: { createdAt: 'ASC' },
      });
      const leads = byApplication.filter((row) => row.isTeamLead);
      if (leads.length > 1) {
        const leadRow = byApplication.find(
          (row) => row.studentId === studentId && row.isTeamLead,
        );
        return leadRow ? [leadRow] : [participation];
      }
      return byApplication;
    }

    return [participation];
  }

  private mapParticipationsToListingRoster(
    rows: Participation[],
  ): Record<string, unknown>[] {
    return rows.map((row) => {
      const student = row.student;
      return {
        id: row.id,
        studentId: row.studentId,
        student_id: row.studentId,
        name: row.fullName || student?.name || '',
        fullName: row.fullName || student?.name || '',
        email: row.email || student?.email || '',
        isTeamLead: row.isTeamLead,
        is_team_lead: row.isTeamLead,
        teamId: row.teamId,
        team_id: row.teamId,
        applicationId: row.applicationId,
      };
    });
  }

  /**
   * Admin/partner queues: one visible row per team project (canonical team lead report).
   * Hides teammate orphan rows and duplicate non-canonical lead reports until DB cleanup.
   */
  private async filterReportsForAdminPartnerQueue(
    reports: StudentReport[],
  ): Promise<StudentReport[]> {
    if (reports.length === 0) {
      return reports;
    }

    const projectKeys = new Set<string>();
    const studentIds = new Set<string>();
    for (const report of reports) {
      studentIds.add(report.studentId);
      const key = this.reportProjectKey(report);
      if (this.looksLikeUuid(key)) {
        projectKeys.add(key);
      }
    }

    if (projectKeys.size === 0) {
      return reports;
    }

    const participations = await this.participantRepository.find({
      where: {
        studentId: In([...studentIds]),
        projectId: In([...projectKeys]),
      },
    });

    const participationByStudentProject = new Map<string, Participation>();
    for (const row of participations) {
      participationByStudentProject.set(
        `${row.studentId}:${row.projectId}`,
        row,
      );
    }

    const canonicalLeadByScope = new Map<string, string | null>();
    const filtered: StudentReport[] = [];

    for (const report of reports) {
      const projectKey = this.reportProjectKey(report);
      if (!this.looksLikeUuid(projectKey)) {
        filtered.push(report);
        continue;
      }

      const participation = participationByStudentProject.get(
        `${report.studentId}:${projectKey}`,
      );
      if (!participation || participation.participationMode !== 'team') {
        filtered.push(report);
        continue;
      }

      const scopeKey = this.participationScopeKey(projectKey, participation);
      if (!canonicalLeadByScope.has(scopeKey)) {
        const canonicalId =
          await this.resolveCanonicalTeamLeadStudentIdForScope(
            projectKey,
            participation,
          );
        canonicalLeadByScope.set(scopeKey, canonicalId);
      }

      const canonicalLeadId = canonicalLeadByScope.get(scopeKey);
      if (!canonicalLeadId) {
        filtered.push(report);
        continue;
      }

      if (report.studentId === canonicalLeadId) {
        filtered.push(report);
      }
    }

    return this.collapseDuplicateTeamProjectReports(filtered);
  }

  private asUnknownRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  /** Empty lead object — production student report UI reads `team_lead.verified` unguarded. */
  private emptyClientTeamLead(): Record<string, string> {
    return {
      name: '',
      fullName: '',
      cnic: '',
      mobile: '',
      email: '',
      university: '',
      degree: '',
      year: '',
      role: '',
      hours: '',
    };
  }

  private emptyClientMetrics(): Record<string, unknown> {
    return {
      total_verified_hours: 0,
      total_active_days: 0,
      engagement_span: 0,
      attendance_frequency: 0,
      weekly_continuity: 0,
      eis_score: 0,
      engagement_category: 'Introductory Engagement',
      hec_compliance: 'below',
    };
  }

  /**
   * Student report page (and older deployed FE) crash when section1.team_lead is null
   * or team_members is a non-array JSON object (`q is not a function` / `.verified` on null).
   */
  private sanitizeSection1ForClient(
    stored: unknown,
    overrides: {
      participation_type?: unknown;
      team_lead?: unknown;
      team_members?: unknown;
      attendance_logs?: unknown;
      metrics?: unknown;
    },
  ): Record<string, unknown> {
    const base = this.asUnknownRecord(stored);
    const teamLead = {
      ...this.emptyClientTeamLead(),
      ...this.asUnknownRecord(overrides.team_lead ?? base.team_lead),
    };
    const metrics = {
      ...this.emptyClientMetrics(),
      ...this.asUnknownRecord(overrides.metrics ?? base.metrics),
    };
    const teamMembers = Array.isArray(overrides.team_members)
      ? overrides.team_members
      : Array.isArray(base.team_members)
        ? base.team_members
        : [];
    const attendanceLogs = Array.isArray(overrides.attendance_logs)
      ? overrides.attendance_logs
      : Array.isArray(base.attendance_logs)
        ? base.attendance_logs
        : [];
    return {
      ...base,
      participation_type:
        overrides.participation_type || base.participation_type || 'individual',
      team_lead: teamLead,
      team_members: teamMembers,
      attendance_logs: attendanceLogs,
      metrics,
    };
  }

  private pickTrimmedString(value: unknown): string {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value))
      return String(value);
    return '';
  }

  private mapRosterRowToSection1Participant(
    row: Record<string, unknown>,
    storedLead?: Record<string, unknown>,
  ): Record<string, unknown> {
    const student = this.asUnknownRecord(row.student);
    const email =
      this.pickTrimmedString(row.email) ||
      this.pickTrimmedString(student.email);
    const storedEmail = storedLead
      ? this.pickTrimmedString(storedLead.email).toLowerCase()
      : '';
    const useStoredLeadFields =
      Boolean(storedLead) && storedEmail && storedEmail === email.toLowerCase();
    const isLead = row.isTeamLead === true || row.is_team_lead === true;
    const fullName =
      this.pickTrimmedString(row.fullName) ||
      this.pickTrimmedString(row.name) ||
      this.pickTrimmedString(student.name);
    const university =
      this.pickTrimmedString(row.universityName) ||
      this.pickTrimmedString(row.university) ||
      this.pickTrimmedString(student.university);
    const academicProgram =
      this.pickTrimmedString(row.academicProgram) ||
      this.pickTrimmedString(row.academic_program);
    const yearOfStudy =
      this.pickTrimmedString(row.yearOfStudy) ||
      this.pickTrimmedString(row.year);

    return {
      id: row.id,
      fullName,
      name: fullName,
      email,
      mobile:
        this.pickTrimmedString(row.mobile) ||
        this.pickTrimmedString(student.phone),
      cnic: this.engagementService.decryptCnicInternal(
        this.pickTrimmedString(row.cnic),
      ),
      university,
      degree:
        academicProgram ||
        this.pickTrimmedString(row.degree) ||
        this.pickTrimmedString(student.major),
      program: this.pickTrimmedString(row.program),
      year: yearOfStudy,
      semester: this.pickTrimmedString(row.semester),
      // The identity form ("Edit academic") reads the engagement field names; without them it
      // reopens with Student ID and Degree program blank.
      universityName: university,
      universityId:
        this.pickTrimmedString(row.universityId) ||
        this.pickTrimmedString(row.university_id),
      academicProgram,
      department: this.pickTrimmedString(row.department),
      yearOfStudy,
      academicIntegrationType:
        this.pickTrimmedString(row.academicIntegrationType) ||
        this.pickTrimmedString(row.academic_integration_type),
      role: isLead ? 'Team Lead' : 'Team member',
      verified: row.emailVerified === true || row.verified === true,
      hours: useStoredLeadFields ? storedLead?.hours : row.hours,
      consent: useStoredLeadFields ? storedLead?.consent : row.consent,
      teamId: row.teamId ?? row.team_id,
      team_id: row.teamId ?? row.team_id,
      isTeamLead: isLead,
    };
  }

  /** True when a project's seats belong to more than one team (several team / application ids or leads). */
  private rosterSpansSeveralTeams(roster: Record<string, unknown>[]): boolean {
    const groups = new Set(
      roster
        .map(
          (row) =>
            this.pickTrimmedString(row.teamId ?? row.team_id) ||
            this.pickTrimmedString(row.applicationId),
        )
        .filter(Boolean),
    );
    const leads = roster.filter(
      (row) => row.isTeamLead === true || row.is_team_lead === true,
    );
    return groups.size > 1 || leads.length > 1;
  }

  /**
   * Participation ids of the report's own team (every seat the author holds, plus the seats sharing
   * their team / application id), so a student's dossier lists only their team's attendance.
   */
  private async reportTeamParticipantIds(
    report: StudentReport,
    projectId: string,
  ): Promise<string[]> {
    const seats = (await this.participantRepository.find({
      where: { projectId },
    })) as unknown as Record<string, unknown>[];
    const own = seats.filter(
      (row) => this.pickTrimmedString(row.studentId) === report.studentId,
    );
    const teamIds = new Set(
      own.map((row) => this.pickTrimmedString(row.teamId)).filter(Boolean),
    );
    const applicationIds = new Set(
      own
        .map((row) => this.pickTrimmedString(row.applicationId))
        .filter(Boolean),
    );
    const inTeam = seats.filter((row) => {
      const teamId = this.pickTrimmedString(row.teamId);
      const applicationId = this.pickTrimmedString(row.applicationId);
      return (
        own.includes(row) ||
        (!!teamId && teamIds.has(teamId)) ||
        // Legacy teammate seats can carry only the shared application id (no teamId).
        (!!applicationId && applicationIds.has(applicationId))
      );
    });
    const scoped =
      teamIds.size || applicationIds.size || this.rosterSpansSeveralTeams(seats)
        ? inTeam
        : seats;
    return scoped.map((row) => this.pickTrimmedString(row.id)).filter(Boolean);
  }

  /**
   * The roster rows that belong to the author's own team. Without a team / application id the whole
   * project roster is only safe on a single-team project (legacy seats); on a multi-team project
   * the author gets just their own row instead of every team's members.
   */
  private scopeRosterToAuthorTeam<T extends Record<string, unknown>>(
    roster: T[],
    scope: { teamId: string; applicationId: string; studentId: string },
  ): T[] {
    const teamOf = (row: T) =>
      this.pickTrimmedString(row.teamId ?? row.team_id);
    if (scope.teamId) {
      return roster.filter((row) => teamOf(row) === scope.teamId);
    }
    if (scope.applicationId) {
      return roster.filter(
        (row) =>
          this.pickTrimmedString(row.applicationId) === scope.applicationId,
      );
    }
    if (!this.rosterSpansSeveralTeams(roster)) return roster;
    return roster.filter(
      (row) =>
        this.pickTrimmedString(row.studentId ?? row.student_id) ===
        scope.studentId,
    );
  }

  /** Live enrollment roster scoped to the report author's team (certificate / dossier source of truth). */
  private async buildLiveSection1TeamFields(report: StudentReport): Promise<{
    team_lead?: Record<string, unknown>;
    team_members: Record<string, unknown>[];
    participation_type: string;
  }> {
    const projectKey = (report.opportunityId || report.project_id || '').trim();
    const storedSection1 = this.asUnknownRecord(report.section1);
    const storedLead = this.asUnknownRecord(storedSection1.team_lead);

    if (!this.looksLikeUuid(projectKey)) {
      return {
        team_members: [],
        participation_type:
          this.pickTrimmedString(storedSection1.participation_type) ||
          'individual',
      };
    }

    const allRoster =
      await this.engagementService.getProjectTeamForReportDossier(projectKey);

    const authorPart = await this.participantRepository.findOne({
      where: { studentId: report.studentId, projectId: projectKey },
    });

    // section1 is student-written: its team id only counts when the author really sits on that
    // team, otherwise any student could pull another team's roster (CNICs, phones) into their report.
    const storedTeamIdRaw = this.pickTrimmedString(
      storedSection1.team_id ??
        storedSection1.teamId ??
        storedLead.team_id ??
        storedLead.teamId,
    );
    const storedTeamId =
      storedTeamIdRaw &&
      allRoster.some(
        (row) =>
          this.pickTrimmedString(row.teamId ?? row.team_id) ===
            storedTeamIdRaw &&
          this.pickTrimmedString(row.studentId ?? row.student_id) ===
            report.studentId,
      )
        ? storedTeamIdRaw
        : '';
    const teamId = (authorPart?.teamId || storedTeamId || '').trim();
    const applicationId = (authorPart?.applicationId || '').trim();

    let scoped = this.scopeRosterToAuthorTeam(allRoster, {
      teamId,
      applicationId,
      studentId: report.studentId,
    });
    if (!teamId && applicationId) {
      const leadsInScope = scoped.filter(
        (row) => row.isTeamLead === true || row.is_team_lead === true,
      );
      if (leadsInScope.length > 1) {
        scoped = scoped.filter((row) => {
          const sid = this.pickTrimmedString(row.studentId ?? row.student_id);
          return sid === report.studentId;
        });
      }
    }

    const isTeam =
      authorPart?.participationMode === 'team' ||
      this.pickTrimmedString(
        storedSection1.participation_type,
      ).toLowerCase() === 'team' ||
      scoped.length > 1;

    if (!isTeam || scoped.length === 0) {
      return {
        team_members: [],
        participation_type:
          this.pickTrimmedString(storedSection1.participation_type) ||
          'individual',
      };
    }

    const canonicalLeadPart = await findCanonicalTeamLeadParticipation(
      this.participantRepository,
      projectKey,
      {
        teamId: teamId || undefined,
        applicationId: applicationId || undefined,
      },
    );
    const leadRow =
      scoped.find((row) => row.id === canonicalLeadPart?.id) ??
      scoped.find(
        (row) => row.isTeamLead === true || row.is_team_lead === true,
      ) ??
      scoped[0];
    const leadId = this.pickTrimmedString(leadRow?.id);
    const memberRows = scoped.filter(
      (row) => this.pickTrimmedString(row.id) !== leadId,
    );

    return {
      participation_type: 'team',
      team_lead: leadRow
        ? this.mapRosterRowToSection1Participant(leadRow, storedLead)
        : undefined,
      team_members: memberRows.map((row) =>
        this.mapRosterRowToSection1Participant(row),
      ),
    };
  }

  private pickTeamLeadReportBySection1(
    group: StudentReport[],
  ): StudentReport | undefined {
    for (const report of group) {
      const section1 = this.asUnknownRecord(report.section1);
      const lead = this.asUnknownRecord(section1.team_lead);
      const leadEmail = this.pickTrimmedString(lead.email).toLowerCase();
      const studentEmail = this.pickTrimmedString(
        report.student?.email,
      ).toLowerCase();
      if (leadEmail && studentEmail && leadEmail === studentEmail) {
        return report;
      }
    }
    return undefined;
  }

  private pickPreferredTeamReportRow(group: StudentReport[]): StudentReport {
    const statusRank = (status: string | null | undefined): number => {
      const st = String(status || '')
        .trim()
        .toLowerCase();
      if (
        [
          'submitted',
          'payment_pending',
          'pending_payment',
          'payment_under_review',
          'partner_verified',
          'paid',
          'verified',
          'finalized',
        ].includes(st)
      ) {
        return 3;
      }
      if (st === 'revision') return 2;
      return 1;
    };
    return [...group].sort((a, b) => {
      const byStatus = statusRank(b.status) - statusRank(a.status);
      if (byStatus !== 0) return byStatus;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    })[0];
  }

  /**
   * When multiple report rows exist for one team scope (legacy member drafts), keep one canonical row.
   * Multiple teams on the same project each keep their own lead report.
   */
  private async collapseDuplicateTeamProjectReports(
    reports: StudentReport[],
  ): Promise<StudentReport[]> {
    if (reports.length <= 1) {
      return reports;
    }

    const projectKeys = new Set<string>();
    const studentIds = new Set<string>();
    for (const report of reports) {
      studentIds.add(report.studentId);
      const key = this.reportProjectKey(report);
      if (this.looksLikeUuid(key)) {
        projectKeys.add(key);
      }
    }

    const participations =
      projectKeys.size > 0
        ? await this.participantRepository.find({
            where: {
              studentId: In([...studentIds]),
              projectId: In([...projectKeys]),
            },
          })
        : [];

    const participationByStudentProject = new Map<string, Participation>();
    for (const row of participations) {
      participationByStudentProject.set(
        `${row.studentId}:${row.projectId}`,
        row,
      );
    }

    const byScope = new Map<string, StudentReport[]>();
    const passthrough: StudentReport[] = [];

    for (const report of reports) {
      const projectKey = this.reportProjectKey(report);
      if (!this.looksLikeUuid(projectKey)) {
        passthrough.push(report);
        continue;
      }

      const participation = participationByStudentProject.get(
        `${report.studentId}:${projectKey}`,
      );
      const bucketKey =
        participation?.participationMode === 'team'
          ? this.participationScopeKey(projectKey, participation)
          : `individual:${projectKey}:${report.studentId}`;

      const bucket = byScope.get(bucketKey) ?? [];
      bucket.push(report);
      byScope.set(bucketKey, bucket);
    }

    const collapsed: StudentReport[] = [...passthrough];
    const canonicalLeadByScope = new Map<string, string | null>();

    for (const [scopeKey, group] of byScope) {
      if (group.length <= 1) {
        collapsed.push(group[0]);
        continue;
      }

      if (scopeKey.startsWith('individual:')) {
        collapsed.push(this.pickPreferredTeamReportRow(group));
        continue;
      }

      if (!canonicalLeadByScope.has(scopeKey)) {
        const canonicalId =
          await this.resolveCanonicalLeadForScopeKey(scopeKey);
        canonicalLeadByScope.set(scopeKey, canonicalId);
      }

      const canonicalId = canonicalLeadByScope.get(scopeKey);
      const leadRows = canonicalId
        ? group.filter((r) => r.studentId === canonicalId)
        : [];
      const keeper =
        (leadRows.length
          ? this.pickPreferredTeamReportRow(leadRows)
          : undefined) ??
        this.pickTeamLeadReportBySection1(group) ??
        this.pickPreferredTeamReportRow(group);

      if (keeper) {
        collapsed.push(keeper);
      }
    }

    return collapsed;
  }

  private summarizeTeamRosterForListing(
    roster: Record<string, unknown>[],
    report: StudentReport,
  ): {
    participation_mode: 'team' | 'individual';
    team_member_count: number;
    team_lead: {
      name: string;
      email: string;
      student_id: string | null;
    } | null;
    team_members: Array<{ name: string; email: string; is_team_lead: boolean }>;
  } {
    const section1 = this.asUnknownRecord(report.section1);
    const declaredTeam =
      this.pickTrimmedString(section1.participation_type).toLowerCase() ===
        'team' ||
      roster.length > 1 ||
      roster.some(
        (row) => row.isTeamLead === true || row.is_team_lead === true,
      );

    if (!declaredTeam) {
      return {
        participation_mode: 'individual',
        team_member_count: 1,
        team_lead: null,
        team_members: [],
      };
    }

    const teamMembers = roster.map((row) => {
      const student = this.asUnknownRecord(row.student);
      const name =
        this.pickTrimmedString(student.name) ||
        this.pickTrimmedString(row.name) ||
        this.pickTrimmedString(row.fullName) ||
        '—';
      const email =
        this.pickTrimmedString(student.email) ||
        this.pickTrimmedString(row.email) ||
        '—';
      const isTeamLead = row.isTeamLead === true || row.is_team_lead === true;
      const studentId =
        this.pickTrimmedString(student.id) ||
        this.pickTrimmedString(row.studentId) ||
        null;
      return { name, email, is_team_lead: isTeamLead, student_id: studentId };
    });

    const leadRow =
      teamMembers.find((m) => m.is_team_lead) ??
      teamMembers.find(
        (m) => m.student_id && m.student_id === report.studentId,
      ) ??
      teamMembers[0];

    return {
      participation_mode: 'team',
      team_member_count: Math.max(teamMembers.length, 1),
      team_lead: leadRow
        ? {
            name: leadRow.name,
            email: leadRow.email,
            student_id: leadRow.student_id,
          }
        : null,
      team_members: teamMembers.map(({ name, email, is_team_lead }) => ({
        name,
        email,
        is_team_lead,
      })),
    };
  }

  private async loadLatestPaymentsForReports(
    reports: StudentReport[],
  ): Promise<Map<string, Payment>> {
    const studentIds = new Set<string>();
    const projectIds = new Set<string>();
    for (const report of reports) {
      const projectId = (
        report.opportunityId ||
        report.project_id ||
        ''
      ).trim();
      if (report.studentId && projectId && this.looksLikeUuid(projectId)) {
        studentIds.add(report.studentId);
        projectIds.add(projectId);
      }
    }
    if (!studentIds.size || !projectIds.size) {
      return new Map();
    }

    const rows = await this.paymentRepository.find({
      where: {
        studentId: In([...studentIds]),
        projectId: In([...projectIds]),
      },
      order: { created_at: 'DESC' },
    });

    const latestByStudentProject = new Map<string, Payment>();
    for (const row of rows) {
      const key = `${row.studentId}:${row.projectId}`;
      if (!latestByStudentProject.has(key)) {
        latestByStudentProject.set(key, row);
      }
    }
    return latestByStudentProject;
  }

  private resolveAdminListingPaymentStatus(
    report: StudentReport,
    latest: Payment | null | undefined,
  ): {
    payment_status: string | null;
    payment_verified: boolean;
  } {
    const derived = this.paymentDerivedFields(
      latest,
      report.status,
      report.admin_status,
      report.faculty_status,
      report.opportunity,
    );
    if (derived.payment_verified) {
      return {
        payment_verified: true,
        payment_status: 'paid',
      };
    }
    if (latest?.status) {
      return {
        payment_verified: false,
        payment_status: latest.status,
      };
    }
    const raw = String(report.status || '').toLowerCase();
    if (['paid', 'partner_verified', 'verified'].includes(raw)) {
      return { payment_verified: true, payment_status: 'paid' };
    }
    if (raw === 'payment_pending' || raw === 'payment_under_review') {
      return { payment_verified: false, payment_status: 'awaiting_payment' };
    }
    if (raw === 'draft') {
      return { payment_verified: false, payment_status: null };
    }
    return {
      payment_verified: false,
      payment_status: derived.payment_status,
    };
  }

  private async mapReportListingsWithTeam(
    reports: StudentReport[],
    opportunityByProjectId?: Map<string, Opportunity>,
  ) {
    const rosterCache = new Map<string, Record<string, unknown>[]>();
    const participationCache = new Map<string, Participation | null>();

    const projectKeys = [
      ...new Set(
        reports
          .map((r) => this.reportProjectKey(r))
          .filter((key) => this.looksLikeUuid(key)),
      ),
    ];
    const studentIds = [...new Set(reports.map((r) => r.studentId))];

    if (projectKeys.length && studentIds.length) {
      const participations = await this.participantRepository.find({
        where: {
          studentId: In(studentIds),
          projectId: In(projectKeys),
        },
      });
      for (const row of participations) {
        participationCache.set(`${row.studentId}:${row.projectId}`, row);
      }
    }

    await Promise.all(
      reports.map(async (report) => {
        const projectKey = this.reportProjectKey(report);
        if (!this.looksLikeUuid(projectKey)) {
          return;
        }
        const participation =
          participationCache.get(`${report.studentId}:${projectKey}`) ?? null;
        const scopeKey = participation
          ? this.participationScopeKey(projectKey, participation)
          : `individual:${projectKey}:${report.studentId}`;
        if (rosterCache.has(scopeKey)) {
          return;
        }
        const rosterRows = await this.loadParticipationRosterForListing(
          report.studentId,
          projectKey,
        );
        rosterCache.set(
          scopeKey,
          this.mapParticipationsToListingRoster(rosterRows),
        );
      }),
    );

    const paymentByStudentProject =
      await this.loadLatestPaymentsForReports(reports);

    return reports.map((report) => {
      const base = this.mapReportListing(report, opportunityByProjectId);
      const projectKey = this.reportProjectKey(report);
      const participation =
        participationCache.get(`${report.studentId}:${projectKey}`) ?? null;
      const scopeKey = participation
        ? this.participationScopeKey(projectKey, participation)
        : `individual:${projectKey}:${report.studentId}`;
      const roster = rosterCache.get(scopeKey) ?? [];
      const latestPayment =
        paymentByStudentProject.get(`${report.studentId}:${projectKey}`) ??
        null;
      const payment = this.resolveAdminListingPaymentStatus(
        report,
        latestPayment,
      );
      return {
        ...base,
        ...this.summarizeTeamRosterForListing(roster, report),
        team_scope_key: scopeKey,
        payment_verified: payment.payment_verified,
        payment_status: payment.payment_status,
      };
    });
  }

  /**
   * Report rows the student app should list: owned rows plus the team-lead canonical row per team project.
   * Used by dashboard, `GET reports/check`, and student-scoped `findAll`.
   */
  private async loadMergedReportEntitiesForStudent(
    studentId: string,
  ): Promise<StudentReport[]> {
    const reportRelations = [
      'student',
      'opportunity',
      'opportunity.organization',
      'faculty',
    ];

    const reportsOwned = await this.studentReportsRepository.find({
      where: { studentId },
      relations: reportRelations,
      order: { createdAt: 'DESC' },
    });

    const participantRows = await this.participantRepository.find({
      where: { studentId },
    });

    // Reuse the same OTP email-claim path used on report deep-link GET.
    const claimed = await this.claimUnlinkedParticipationsByEmail(studentId);
    const seenPid = new Set(participantRows.map((p) => p.id));
    for (const row of claimed) {
      if (!seenPid.has(row.id)) {
        seenPid.add(row.id);
        participantRows.push(row);
      }
    }

    const uniqOpp = new Set<string>();
    const registerOpp = (key?: string | null) => {
      const s = (key || '').trim();
      if (this.looksLikeUuid(s)) {
        uniqOpp.add(s);
      }
    };
    for (const r of reportsOwned) {
      registerOpp(r.opportunityId ?? null);
      registerOpp(r.project_id ?? null);
    }
    for (const p of participantRows) {
      registerOpp(p.projectId ?? null);
    }

    const mergedReports: StudentReport[] = [];
    const seenRep = new Set<string>();
    const oppServedCanonical = new Set<string>();

    for (const oid of uniqOpp) {
      const { report } = await this.resolveReportRecordForParticipantRead(
        studentId,
        oid,
      );
      if (!report || seenRep.has(report.id)) {
        continue;
      }
      mergedReports.push(report);
      seenRep.add(report.id);
      oppServedCanonical.add(oid);
    }

    for (const r of reportsOwned) {
      const k = (r.opportunityId || r.project_id || '').trim();
      if (this.looksLikeUuid(k) && oppServedCanonical.has(k)) {
        continue;
      }
      if (!seenRep.has(r.id)) {
        mergedReports.push(r);
        seenRep.add(r.id);
      }
    }

    mergedReports.sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
    return mergedReports;
  }

  /** @see loadMergedReportEntitiesForStudent */
  async getMergedReportsForParticipant(
    studentId: string,
  ): Promise<StudentReport[]> {
    return this.loadMergedReportEntitiesForStudent(studentId);
  }

  /**
   * Public, unauthenticated: resolve QR / link key to verified status only (no PII or report body).
   * Lookup order: verification_public_slug, then report id, then project_id (legacy).
   */
  async getPublicImpactReportVerification(verificationKey: string) {
    const key = (verificationKey || '').trim();
    if (!key) {
      throw new NotFoundException();
    }

    const verificationRelations = ['opportunity', 'opportunity.organization'];

    let report =
      (await this.studentReportsRepository.findOne({
        where: { verificationPublicSlug: key },
        relations: verificationRelations,
      })) ?? null;

    if (!report && this.looksLikeUuid(key)) {
      report = await this.studentReportsRepository.findOne({
        where: { id: key },
        relations: verificationRelations,
      });
    }

    if (!report) {
      const rows = await this.studentReportsRepository.find({
        where: { project_id: key },
        relations: verificationRelations,
        order: { adminApprovedAt: 'DESC', updatedAt: 'DESC' },
        take: 1,
      });
      report = rows[0] ?? null;
    }

    if (!report) {
      throw new NotFoundException();
    }

    const project_title =
      (report.opportunity?.title || 'Impact report').trim() || 'Impact report';
    const publicStatus = this.toPublicReportStatus(
      report.status,
      report.opportunity,
    );
    const latestPayment = await this.findLatestManualPayment(
      report.studentId,
      report.opportunityId || report.project_id,
    );
    const paymentStatus = latestPayment?.status ?? null;
    const verified =
      report.admin_status === 'approved' &&
      report.faculty_status !== 'rejected' &&
      (report.status === 'verified' || report.status === 'paid');

    if (!verified) {
      const approvalContext = this.getPublicReportApprovalContext(report);
      const requiresFee = isPrivateCandidateOpportunity(report.opportunity);
      const feeCleared =
        !requiresFee || (await this.isReportFeeClearedForApprovals(report));
      const paymentPending =
        requiresFee &&
        (!feeCleared ||
          report.status === 'payment_pending' ||
          report.status === 'payment_under_review' ||
          paymentStatus === PaymentStatus.PENDING);
      const workflowStage =
        feeCleared &&
        approvalContext.requires_partner_approval &&
        !isReportPartnerStepSatisfied(report.partner_status)
          ? 'pending_partner'
          : feeCleared
            ? 'pending_admin'
            : undefined;

      return {
        success: true,
        verified: false,
        project_title,
        workflow_stage: paymentPending ? undefined : workflowStage,
        approval_stage: paymentPending ? undefined : workflowStage,
        status: publicStatus,
        report_status: paymentPending ? 'pending_payment' : publicStatus,
        partner_approval_status: report.partner_status,
        admin_approval_status: report.admin_status,
        payment_status: paymentStatus,
        ...approvalContext,
      };
    }

    // Flashcard / verification CII: latest available score and badge, no per-criterion detail.
    const ciiV45Lock = report.ciiV45Lock;
    const publicLevel =
      pickCiiV45DisplayBadge(report.ciiV45, ciiV45Lock) ??
      (report.ciiV45 as { finalBadge?: { level?: number; name?: string } })
        ?.finalBadge ??
      null;
    const publishedScore = pickCiiV45DisplayScore(report.ciiV45, ciiV45Lock);
    const lockedFinal =
      publishedScore == null ? null : Math.round(publishedScore);

    return {
      success: true,
      verified: true,
      project_title,
      verified_at: report.adminApprovedAt
        ? new Date(report.adminApprovedAt).toISOString()
        : null,
      record_id: report.verificationPublicSlug || report.id,
      university: report.section1?.team_lead?.university || null,
      partner_name:
        report.opportunity?.organization?.name ||
        (
          report.opportunity?.partner_organization as
            | { organization_name?: string }
            | undefined
        )?.organization_name ||
        null,
      cii_score: lockedFinal,
      level: publicLevel
        ? { level: publicLevel.level, name: publicLevel.name }
        : null,
      // R3: a 90+ CII whose L6 award is still pending carries no badge, only this status.
      ...(ciiV45Lock?.badgeStatus
        ? { badge_status: ciiV45Lock.badgeStatus }
        : {}),
    };
  }

  private collectEvidenceUrls(report: StudentReport): string[] {
    return collectReportEvidenceFiles(report).map((file) => file.url);
  }

  private async findLatestManualPayment(
    studentId: string,
    projectId: string | null | undefined,
  ) {
    if (!projectId) return null;
    return this.paymentRepository.findOne({
      where: { studentId, projectId },
      order: { created_at: 'DESC' },
    });
  }

  private paymentDerivedFields(
    latest: Payment | null | undefined,
    rawReportStatus: string,
    adminStatus?: string | null,
    facultyStatus?: string | null,
    opportunity?: Opportunity | null,
  ) {
    const publicStatus = this.resolveStudentFacingReportStatus(
      rawReportStatus,
      adminStatus,
      undefined,
      facultyStatus,
      opportunity,
    );
    const reportStatus = String(rawReportStatus || '').toLowerCase();
    const stillDraft =
      !reportStatus ||
      reportStatus === 'draft' ||
      reportStatus === 'continue' ||
      reportStatus === 'none' ||
      publicStatus === 'draft' ||
      publicStatus === 'revision';
    // A leftover join/reporting-fee payment row must not promote an unsubmitted
    // draft to paid/verified — that locks the student wizard and never reaches faculty.
    if (stillDraft) {
      return {
        status: publicStatus === 'continue' ? 'draft' : publicStatus || 'draft',
        payment_verified: false,
        payment_status: latest?.status ?? null,
      };
    }
    // A retracted report must read as 'closed' even when an old approved payment row exists for
    // this project — otherwise a stale `latest.status === APPROVED` (e.g. a private-candidate fee
    // paid long before the admin later closed the report) silently promotes it back to
    // 'verified'/'paid', indistinguishable from a live published report.
    if (reportStatus === 'closed') {
      return {
        status: 'closed',
        payment_verified: false,
        payment_status: latest?.status ?? null,
      };
    }
    const payment_verified =
      latest?.status === PaymentStatus.APPROVED ||
      ['paid', 'partner_verified', 'verified'].includes(reportStatus);
    const adminApproved = adminStatus === 'approved';
    const payment_status = payment_verified ? 'paid' : (latest?.status ?? null);
    const status = payment_verified
      ? adminApproved
        ? 'verified'
        : 'paid'
      : publicStatus;

    return {
      status,
      payment_verified,
      payment_status,
      ...(payment_verified ? { report_status: status } : {}),
    };
  }

  /**
   * Reporting unlocks only after the full approval chain:
   * faculty (or N/A) → partner (or N/A) → CIEL admin live.
   * Creators do not bypass this — only enrollment does after live.
   */
  private assertStudentOpportunityReportableForWrite(opp: Opportunity | null) {
    if (!opp) return;
    const facultyOk =
      opp.faculty_verified === true ||
      String(opp.facultyApprovalStatus || '').toLowerCase() === 'approved' ||
      String(opp.facultyApprovalStatus || '').toLowerCase() ===
        'not_applicable' ||
      String(opp.faculty_verification_status || '').toLowerCase() ===
        'not_required' ||
      String(opp.faculty_verification_status || '').toLowerCase() ===
        'faculty_verified';
    const partnerOk =
      opp.requiresPartnerApproval !== true ||
      opp.partnerVerified === true ||
      String(opp.partnerApprovalStatus || '').toLowerCase() === 'approved' ||
      String(opp.partnerApprovalStatus || '').toLowerCase() ===
        'not_applicable';
    const liveOk =
      opp.admin_approved === true &&
      (opp.workflowStage === 'live' ||
        String(opp.status || '').toLowerCase() === 'active' ||
        String(opp.status || '').toLowerCase() === 'live');

    // Student-created listings must clear faculty → partner → admin.
    // Faculty/partner/org listings also must be admin-live before a student report starts.
    if (opp.isStudentCreated) {
      if (!facultyOk || !partnerOk || !liveOk) {
        throw new ForbiddenException(
          'This opportunity is not live yet. Faculty approval, partner verification (if required), and CIEL PK admin approval must complete before starting a report.',
        );
      }
      return;
    }

    if (!liveOk) {
      throw new ForbiddenException(
        'This opportunity is not live yet. Wait until CIEL PK publishes it before starting a report.',
      );
    }
  }

  /** After project end + 60 days (unless reopened), student report writes/submits lock. */
  private assertReportingWindowOpen(opp: Opportunity | null) {
    if (!opp?.timeline) return;
    if (canEditOrSubmitReport(opp.timeline)) return;
    const until = getReportingCloseDate(opp.timeline);
    throw new ForbiddenException(
      until
        ? `${REPORTING_WINDOW_CLOSED_MESSAGE} (closed after ${until}).`
        : REPORTING_WINDOW_CLOSED_MESSAGE,
    );
  }

  private participationAllowsReportStart(
    status: string | null | undefined,
  ): boolean {
    return ['accepted', 'approved', 'verified', 'paid', 'finalized'].includes(
      String(status || '').toLowerCase(),
    );
  }

  /** A repair problem must never break a read/write: failures are logged and treated as "no seat". */
  private async healApprovedSeat(
    studentId: string,
    opportunityId: string,
  ): Promise<boolean> {
    if (!this.opportunityApplicationsService) return false;
    try {
      return await this.opportunityApplicationsService.ensureSeatsForApprovedStudent(
        studentId,
        opportunityId,
      );
    } catch (err) {
      this.logger.warn(
        `Approved-seat self-heal failed for student ${studentId} on ${opportunityId}: ${(err as Error)?.message}`,
      );
      return false;
    }
  }

  /**
   * Student-created listing: the creator may start the report immediately once it is live.
   * Faculty / CLPK / NGO / partner listings require an approved enrollment first (Apply Now).
   */
  private async assertStudentEnrolledToStartReport(
    studentId: string,
    opp: Opportunity | null,
  ): Promise<void> {
    if (!opp?.id) return;
    if (opp.isStudentCreated && opp.creatorId === studentId) return;
    let mine = await this.participantRepository.findOne({
      where: { studentId, projectId: opp.id },
    });
    if (this.participationAllowsReportStart(mine?.status)) return;
    // Approved application but the seat is missing/unusable: rebuild it instead of telling an
    // approved student to "wait for approval".
    if (await this.healApprovedSeat(studentId, opp.id)) {
      mine = await this.participantRepository.findOne({
        where: { studentId, projectId: opp.id },
      });
      if (this.participationAllowsReportStart(mine?.status)) return;
    }
    throw new ForbiddenException(
      'Apply to this opportunity and wait for approval before starting a report.',
    );
  }

  /**
   * Faculty supervision before a NEW impact report (rules in report-supervision.util). Read by the
   * student report page, enforced when the report row is first created.
   */
  private async computeReportSupervision(studentId: string, opp: Opportunity) {
    const ownerId = await this.resolveTeamReportOwnerStudentId(
      studentId,
      opp.id,
    );
    const [report, seat] = await Promise.all([
      this.findExistingStudentReport(ownerId, opp.id),
      findPreferredProjectEnrollment(
        this.participantRepository,
        ownerId,
        opp.id,
      ),
    ]);
    const named = namedSupervisorEmail(seat);
    const oppFaculty = opp.facultyId
      ? await this.usersRepository.findOne({
          where: { id: opp.facultyId },
          select: ['id', 'email'],
        })
      : null;
    const required =
      !!seat &&
      supervisionRequiredForReport({
        isStudentCreated: !!opp.isStudentCreated,
        namedEmail: named,
        opportunityFacultyEmails: opportunitySupervisorEmails(
          opp,
          oppFaculty?.email,
        ),
      });
    const account = named
      ? await this.usersRepository
          .createQueryBuilder('u')
          .select(['u.id', 'u.name', 'u.role'])
          .where('LOWER(TRIM(u.email)) = :email', { email: named })
          .getOne()
      : null;
    const confirmedAt = seat?.facultySupervisionConfirmedAt ?? null;
    return {
      seat,
      ownerId,
      state: {
        required,
        confirmed: !!confirmedAt,
        // Reports already started are never stopped by this rule.
        blocked: required && !confirmedAt && !report,
        report_started: !!report,
        faculty_email: named || null,
        faculty_name:
          account?.role === UserRole.FACULTY ? account.name || null : null,
        faculty_registered: account?.role === UserRole.FACULTY,
        confirmed_at: confirmedAt ? confirmedAt.toISOString() : null,
        requested_at: seat?.facultySupervisionRequestedAt
          ? seat.facultySupervisionRequestedAt.toISOString()
          : null,
      },
    };
  }

  async getReportSupervision(studentId: string, opportunityId: string) {
    const opp = this.looksLikeUuid(opportunityId)
      ? await this.opportunitiesRepository.findOne({
          where: { id: opportunityId },
        })
      : null;
    if (!opp) throw new NotFoundException('Opportunity not found');
    const { state } = await this.computeReportSupervision(studentId, opp);
    return { success: true, data: state };
  }

  /** Refuses creating a new report row while the named faculty has not confirmed the student. */
  private async assertFacultySupervisionForNewReport(
    studentId: string,
    opp: Opportunity | null,
  ): Promise<void> {
    if (!opp?.id) return;
    const { seat, ownerId, state } = await this.computeReportSupervision(
      studentId,
      opp,
    );
    if (!state.blocked || !seat) return;
    // First block for a seat registered before this rule existed: ask the faculty once.
    if (!seat.facultySupervisionRequestedAt) {
      await this.sendSupervisionRequest(seat, ownerId, opp).catch(() => false);
    }
    throw new ForbiddenException({
      statusCode: 403,
      error: 'Forbidden',
      code: FACULTY_SUPERVISION_PENDING,
      faculty_email: state.faculty_email,
      message: `Your faculty supervisor (${state.faculty_email}) must confirm that they supervise you before you can start this report. We have asked them; you can send a reminder from the report page.`,
    });
  }

  private async sendSupervisionRequest(
    seat: Participation,
    ownerId: string,
    opp: Opportunity,
  ): Promise<boolean> {
    const to = namedSupervisorEmail(seat);
    if (!to) return false;
    const [owner, faculty, teamSize] = await Promise.all([
      this.usersRepository.findOne({
        where: { id: ownerId },
        select: ['id', 'name'],
      }),
      this.usersRepository
        .createQueryBuilder('u')
        .select(['u.id', 'u.name'])
        .where('LOWER(TRIM(u.email)) = :email', { email: to })
        .getOne(),
      seat.teamId
        ? this.participantRepository.count({
            where: { projectId: opp.id, teamId: seat.teamId },
          })
        : Promise.resolve(1),
    ]);
    const sent = await this.mailService.sendReportSupervisionRequest({
      to,
      facultyName: faculty?.name ?? null,
      studentName: owner?.name || seat.fullName || 'A student',
      title: opp.title || '',
      teamSize,
    });
    await this.participantRepository.update(
      { id: seat.id },
      { facultySupervisionRequestedAt: new Date() },
    );
    return sent !== false;
  }

  /** Student reminder to the faculty who still has to confirm supervision (throttled per seat). */
  async remindReportSupervision(studentId: string, opportunityId: string) {
    const opp = this.looksLikeUuid(opportunityId)
      ? await this.opportunitiesRepository.findOne({
          where: { id: opportunityId },
        })
      : null;
    if (!opp) throw new NotFoundException('Opportunity not found');
    const { seat, ownerId, state } = await this.computeReportSupervision(
      studentId,
      opp,
    );
    if (!seat || !state.blocked) {
      throw new BadRequestException(
        'No faculty confirmation is needed to start this report.',
      );
    }
    const last = seat.facultySupervisionRequestedAt?.getTime() ?? 0;
    if (Date.now() - last < SUPERVISION_REQUEST_RESEND_MS) {
      return {
        success: true,
        sent: false,
        message: `Your faculty was emailed recently. You can send another reminder after ${new Date(last + SUPERVISION_REQUEST_RESEND_MS).toISOString()}.`,
        next_allowed_at: new Date(
          last + SUPERVISION_REQUEST_RESEND_MS,
        ).toISOString(),
      };
    }
    const sent = await this.sendSupervisionRequest(seat, ownerId, opp);
    return {
      success: true,
      sent,
      message: sent
        ? `Reminder sent to ${state.faculty_email}.`
        : 'The reminder could not be sent. Try again later or contact CIEL PK.',
    };
  }

  /** Lead / solo seats waiting for (or recently given) this faculty member's confirmation. */
  async listFacultySupervisionRequests(userId: string) {
    const me = await this.usersRepository.findOne({
      where: { id: userId },
      select: ['id', 'email'],
    });
    const email = this.normalizeEmail(me?.email);
    if (!email) return { success: true, data: { pending: [], confirmed: [] } };
    const seats = await this.participantRepository
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.student', 'student')
      .where(
        // Same rule as namedSupervisorEmail(): a blank primary falls back to the supervisor email.
        "LOWER(TRIM(COALESCE(NULLIF(TRIM(p.primaryFacultyEmail), ''), p.facultySupervisorEmail, ''))) = :email",
        { email },
      )
      .andWhere('p.status IN (:...st)', {
        st: ['accepted', 'approved', 'verified', 'paid', 'finalized'],
      })
      .andWhere('(p.teamId IS NULL OR p.isTeamLead = true)')
      .orderBy('p.createdAt', 'DESC')
      .getMany();
    const { pending, confirmed } = await this.supervisionRowsForSeats(seats);
    return {
      success: true,
      data: { pending, confirmed: confirmed.slice(0, 50) },
    };
  }

  /**
   * CIEL PK: every lead / solo seat still waiting for its named faculty's confirmation, across all
   * faculty, so an admin can confirm on a faculty member's behalf when they never respond.
   */
  async listPendingSupervisionForAdmin() {
    const seats = await this.participantRepository
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.student', 'student')
      .where(
        "LOWER(TRIM(COALESCE(NULLIF(TRIM(p.primaryFacultyEmail), ''), p.facultySupervisorEmail, ''))) <> ''",
      )
      .andWhere('p.facultySupervisionConfirmedAt IS NULL')
      .andWhere('p.status IN (:...st)', {
        st: ['accepted', 'approved', 'verified', 'paid', 'finalized'],
      })
      .andWhere('(p.teamId IS NULL OR p.isTeamLead = true)')
      .orderBy('p.createdAt', 'DESC')
      .take(300)
      .getMany();
    const { pending } = await this.supervisionRowsForSeats(seats);
    return { success: true, data: { pending } };
  }

  /** Supervision rows for lead / solo seats, split by whether the faculty has confirmed; exempt seats dropped. */
  private async supervisionRowsForSeats(seats: Participation[]) {
    const oppIds = [...new Set(seats.map((s) => s.projectId).filter(Boolean))];
    const opps = oppIds.length
      ? await this.opportunitiesRepository.find({ where: { id: In(oppIds) } })
      : [];
    const oppById = new Map(opps.map((o) => [o.id, o]));
    const facultyIds = [
      ...new Set(opps.map((o) => o.facultyId).filter(Boolean)),
    ] as string[];
    const facultyUsers = facultyIds.length
      ? await this.usersRepository.find({
          where: { id: In(facultyIds) },
          select: ['id', 'email'],
        })
      : [];
    const facultyEmailById = new Map(facultyUsers.map((u) => [u.id, u.email]));
    const pending: Record<string, unknown>[] = [];
    const confirmed: Record<string, unknown>[] = [];
    for (const seat of seats) {
      const opp = oppById.get(seat.projectId);
      if (!opp) continue;
      const required = supervisionRequiredForReport({
        isStudentCreated: !!opp.isStudentCreated,
        namedEmail: namedSupervisorEmail(seat),
        opportunityFacultyEmails: opportunitySupervisorEmails(
          opp,
          opp.facultyId ? facultyEmailById.get(opp.facultyId) : null,
        ),
      });
      if (!required) continue;
      const members = seat.teamId
        ? await this.participantRepository.find({
            where: { projectId: opp.id, teamId: seat.teamId },
            relations: ['student'],
          })
        : [seat];
      const row = {
        participation_id: seat.id,
        opportunity_id: opp.id,
        opportunity_title: opp.title,
        faculty_email: namedSupervisorEmail(seat),
        student_name: seat.student?.name || seat.fullName || 'Student',
        student_email: seat.student?.email || seat.email || null,
        university: seat.universityName || seat.student?.university || null,
        department: seat.department || seat.academicProgram || null,
        participation_type: seat.teamId ? 'team' : 'individual',
        team_members: members.map((m) => ({
          name: m.student?.name || m.fullName || 'Student',
          email: m.student?.email || m.email || null,
          lead: m.id === seat.id,
        })),
        requested_at: seat.facultySupervisionRequestedAt
          ? seat.facultySupervisionRequestedAt.toISOString()
          : null,
        confirmed_at: seat.facultySupervisionConfirmedAt
          ? seat.facultySupervisionConfirmedAt.toISOString()
          : null,
      };
      if (seat.facultySupervisionConfirmedAt) confirmed.push(row);
      else pending.push(row);
    }
    return { pending, confirmed };
  }

  /**
   * The named faculty (or CIEL PK admin on their behalf) confirms a lead / solo seat; a team is
   * confirmed as a whole. Idempotent.
   */
  async confirmReportSupervision(userId: string, participationId: string) {
    const actor = await this.usersRepository.findOne({
      where: { id: userId },
      select: ['id', 'email', 'role'],
    });
    if (!actor) throw new ForbiddenException('Sign in again to confirm.');
    const seat = this.looksLikeUuid(participationId)
      ? await this.participantRepository.findOne({
          where: { id: participationId },
        })
      : null;
    if (!seat) throw new NotFoundException('Student seat not found');
    const isAdmin = actor.role === UserRole.SUPER_ADMIN;
    const named = namedSupervisorEmail(seat);
    if (!isAdmin && (!named || named !== this.normalizeEmail(actor.email))) {
      throw new ForbiddenException(
        'Only the faculty member named as this student’s primary supervisor can confirm.',
      );
    }
    const at = seat.facultySupervisionConfirmedAt ?? new Date();
    const by = seat.facultySupervisionConfirmedBy ?? actor.id;
    const where = seat.teamId
      ? { projectId: seat.projectId, teamId: seat.teamId }
      : { id: seat.id };
    const team = await this.participantRepository.find({ where });
    const fresh = team.filter((m) => !m.facultySupervisionConfirmedAt);
    if (fresh.length) {
      await this.participantRepository.update(
        { id: In(fresh.map((m) => m.id)) },
        {
          facultySupervisionConfirmedAt: at,
          facultySupervisionConfirmedBy: by,
        },
      );
      const opp = await this.opportunitiesRepository.findOne({
        where: { id: seat.projectId },
        select: ['id', 'title'],
      });
      if (this.notificationsService) {
        for (const m of fresh) {
          if (!m.studentId) continue;
          await this.notificationsService
            .createNotification(m.studentId, {
              type: 'approval',
              title: 'Faculty confirmed: you can start the report',
              message: `${isAdmin ? 'CIEL PK' : 'Your faculty supervisor'} confirmed your participation in "${opp?.title || 'your project'}". You can now start the impact report.`,
            })
            .catch(() => undefined);
        }
      }
    }
    return {
      success: true,
      data: {
        participation_id: seat.id,
        confirmed_at: at.toISOString(),
        confirmed_seats: team.length,
      },
    };
  }

  async uploadFile(
    file: Express.Multer.File,
    section: string,
    studentId: string,
  ): Promise<string> {
    const folder = `student-reports-temp/${studentId}/${section}`;
    return this.s3Service.uploadFile(file, folder);
  }

  /**
   * section11 legitimately carries the student's own self-triggered AI audit text
   * (summary_text/audit_meta) from the report wizard's final step, so the whole object can't be
   * rejected outright — but ai_generated_impact_score/institutional_alignment_score/
   * verified_narrative are meant to be admin-computed only (see updateReportAiScore). Without this
   * strip, createReport/saveDraft persisted the client's section11 object verbatim, so a student
   * could self-inflate their own score via a raw API call. Same bug class as the read-side leak
   * this pass also fixed in the student's own report detail response.
   */
  private stripStudentWritableSection11(
    section11: unknown,
  ): Record<string, unknown> | undefined {
    if (!section11 || typeof section11 !== 'object') return undefined;
    const rest: Record<string, unknown> = {
      ...(section11 as Record<string, unknown>),
    };
    delete rest.ai_generated_impact_score;
    delete rest.institutional_alignment_score;
    delete rest.verified_narrative;
    // Read as a score fallback by walls / ranking; the student UI never sends it.
    delete rest.cii_score;
    return rest;
  }

  /** Draft saves must not keep a previous submit's CII snapshot (e.g. after admin delete + rewrite). */
  private stripDraftCiiFromSection11(
    section11: unknown,
  ): Record<string, unknown> | undefined {
    const stripped = this.stripStudentWritableSection11(section11);
    if (!stripped) return undefined;
    const rest: Record<string, unknown> = { ...stripped };
    delete rest.cii_index;
    delete rest.ciiIndex;
    return rest;
  }

  /** On submit, fold root-level cii_index into section11 so reload can read the snapshot. */
  private mergeSubmitCiiIntoSection11(
    section11: unknown,
    ciiIndex: unknown,
  ): Record<string, unknown> | undefined {
    const base = this.stripStudentWritableSection11(section11) ?? {};
    if (ciiIndex && typeof ciiIndex === 'object') {
      return { ...base, cii_index: ciiIndex };
    }
    return Object.keys(base).length ? base : undefined;
  }

  private resolveSubmitIntent(
    parsedData: ParsedReportFormData,
    forceSubmit: boolean,
  ): boolean {
    if (forceSubmit) return true;
    const submitSignal =
      parsedData?.submit ??
      parsedData?.is_submit ??
      parsedData?.final_submit ??
      parsedData?.action;
    if (typeof submitSignal === 'boolean') return submitSignal;
    if (typeof submitSignal === 'string') {
      const normalized = submitSignal.trim().toLowerCase();
      return ['true', '1', 'yes', 'submit', 'submitted'].includes(normalized);
    }
    return false;
  }

  /**
   * Team projects: only the canonical team lead may edit or submit the shared report body.
   * Teammates update attendance via engagement APIs only.
   */
  private async assertTeamLeadMayWriteReport(
    studentId: string,
    opportunityId: unknown,
  ): Promise<void> {
    if (
      opportunityId === null ||
      opportunityId === undefined ||
      opportunityId === ''
    )
      return;
    const oid = stringifyLoose(opportunityId).trim();
    if (!this.looksLikeUuid(oid)) return;

    const mine = await findPreferredProjectEnrollment(
      this.participantRepository,
      studentId,
      oid,
    );
    if (!mine) return;

    const canonicalLeadId = await resolveCanonicalLeadStudentIdForViewer(
      this.participantRepository,
      oid,
      mine,
    );
    if (!canonicalLeadId) {
      if (!enrollmentLooksLikeTeam(mine)) return;
      if (mine.isTeamLead) return;
      return;
    }
    if (canonicalLeadId !== studentId) {
      throw new ForbiddenException(
        'Only the team lead can edit and submit the impact report for this team project. You may update your attendance in Section 1; your team lead files the report.',
      );
    }
  }

  private async assertTeamLeadMaySubmitReport(
    studentId: string,
    opportunityId: unknown,
  ): Promise<void> {
    await this.assertTeamLeadMayWriteReport(studentId, opportunityId);
  }

  private normalizeEmail(value: unknown): string {
    return stringifyLoose(value || '')
      .trim()
      .toLowerCase();
  }

  private resolveReportFacultyEmail(
    report: StudentReport,
    opportunity?: Opportunity | null,
  ): string {
    const s1 =
      report.section1 && typeof report.section1 === 'object'
        ? (report.section1 as { faculty_supervisor_email?: unknown })
        : {};
    const supervision =
      opportunity?.supervision && typeof opportunity.supervision === 'object'
        ? (opportunity.supervision as Record<string, unknown>)
        : {};
    return (
      this.normalizeEmail(report.faculty?.email) ||
      this.normalizeEmail(s1.faculty_supervisor_email) ||
      this.normalizeEmail(supervision.official_email) ||
      this.normalizeEmail(supervision.supervisor_email) ||
      this.normalizeEmail(supervision.email)
    );
  }

  /** Same source order as `OpportunitiesService.resolvePartnerEmail` (first valid email wins). */
  private resolveReportPartnerEmail(opportunity?: Opportunity | null): string {
    if (!opportunity) return '';
    const collab = opportunity.external_partner_collaboration as
      | { official_email?: string }
      | undefined;
    const fromCollab =
      collab && typeof collab.official_email === 'string'
        ? collab.official_email
        : undefined;
    const sup = opportunity.supervision as
      | { external_partner_email?: string; partner_email?: string }
      | undefined;
    const fromSupExt =
      sup && typeof sup.external_partner_email === 'string'
        ? sup.external_partner_email
        : undefined;
    const fromSupPartner =
      sup && typeof sup.partner_email === 'string'
        ? sup.partner_email
        : undefined;
    const ctx = opportunity.executing_context as
      | { partner?: { official_email?: string } }
      | undefined;
    const fromCtx =
      ctx?.partner && typeof ctx.partner.official_email === 'string'
        ? ctx.partner.official_email
        : undefined;
    const po = opportunity.partner_organization as
      | { official_email?: string }
      | undefined;
    const fromPo =
      po && typeof po.official_email === 'string'
        ? po.official_email
        : undefined;
    for (const c of [fromCollab, fromSupExt, fromSupPartner, fromCtx, fromPo]) {
      const e = this.normalizeEmail(c || '');
      if (e && e.includes('@')) return e;
    }
    return '';
  }

  /** CII Confirm already sets admin_status, so a later Approve would skip package mail. */
  async notifyPackagePublishedAfterCiiLock(reportId: string): Promise<void> {
    const report = await this.studentReportsRepository.findOne({
      where: { id: reportId },
    });
    if (!report) return;
    const admin = String(report.admin_status || '')
      .trim()
      .toLowerCase();
    if (admin !== 'approved' && admin !== 'verified') return;
    await this.notifyReviewPackagePublished(report);
  }

  /** After Super Admin publishes, send the student Impact Package. Faculty / student / university get the analysis report; partner / NGO get the same package without it. */
  /**
   * Report submitted / resubmitted → the faculty supervisor (first reviewer) hears about it: an
   * email with the link to their review page and an in-app notice. Resolved from the linked
   * faculty account, else the supervisor email the team lead gave in Section 1. Never throws.
   */
  private async notifyFacultyReportSubmitted(
    report: StudentReport,
    input: {
      projectTitle: string;
      publicCode?: string | null;
      studentName: string;
      resubmitted?: boolean;
    },
  ): Promise<void> {
    try {
      const faculty = report.facultyId
        ? await this.usersRepository.findOne({
            where: { id: report.facultyId },
          })
        : null;
      const s1 = (report.section1 || {}) as {
        faculty_supervisor_email?: unknown;
        faculty_supervisor_name?: unknown;
      };
      const to =
        this.normalizeEmail(faculty?.email) ||
        this.normalizeEmail(s1.faculty_supervisor_email);
      const facultyName =
        (typeof faculty?.name === 'string' && faculty.name.trim()) ||
        (typeof s1.faculty_supervisor_name === 'string'
          ? s1.faculty_supervisor_name.trim()
          : '') ||
        null;
      if (to) {
        await this.mailService.sendFacultyReportSubmittedForReview({
          to,
          facultyName,
          studentName: input.studentName,
          projectTitle: input.projectTitle,
          publicCode: input.publicCode ?? null,
          reportId: report.id,
          resubmitted: input.resubmitted === true,
        });
      }
      if (faculty?.id && this.notificationsService) {
        await this.notificationsService.createNotification(faculty.id, {
          type: 'approval',
          title: input.resubmitted ? 'Report resubmitted' : 'Report submitted',
          message: `${input.studentName} ${input.resubmitted ? 'resubmitted' : 'submitted'} the impact report for "${input.projectTitle}". CIEL PK Admin reviews it; the approved package opens in your Reports once Admin accepts it.`,
        });
      }
    } catch (error) {
      this.logger.warn(
        `Faculty report-submitted notice failed for report ${report.id}: ${(error as Error)?.message}`,
      );
    }
  }

  private async notifyReviewPackagePublished(
    report: StudentReport,
  ): Promise<void> {
    if (typeof this.mailService.sendReportPackagePublished !== 'function') {
      return;
    }
    const full = await this.studentReportsRepository.findOne({
      where: { id: report.id },
      relations: ['student', 'faculty', 'opportunity'],
    });
    if (!full) return;
    const frontendBase =
      this.configService.get<string>('FRONTEND_URL') ||
      this.configService.get<string>('APP_URL') ||
      '';
    const pack = buildReportReviewPackage(full, frontendBase);
    try {
      await this.studentReportsRepository.update(full.id, {
        review_package: pack,
      } as unknown as import('typeorm').QueryDeepPartialEntity<StudentReport>);
    } catch (error) {
      this.logger.warn(
        `Could not persist published review package for report ${full.id}: ${(error as Error)?.message}`,
      );
    }
    const projectTitle =
      full.opportunity?.title || full.project_id || 'Community Service report';
    const studentName = full.student?.name || 'Student';
    const seen = new Set<string>();
    const send = async (
      to: string,
      audience: 'student' | 'faculty' | 'partner' | 'university' | 'admin',
    ) => {
      const email = this.normalizeEmail(to);
      if (!email || !email.includes('@') || seen.has(email)) return;
      seen.add(email);
      const reviewHref = pack.stakeholder_hrefs[audience];
      const includeAnalysis = reviewPackageIncludesAnalysis(audience);
      const analysisHref = includeAnalysis
        ? pack.analysis_hrefs[audience] || pack.ai_analyser_href
        : undefined;
      const flashHref =
        audience === 'admin'
          ? pack.admin_doc_hrefs.flashcard
          : audience === 'student'
            ? pack.documents.flashcard.href
            : `${reviewHref}${reviewHref.includes('?') ? '&' : '?'}doc=flashcard`;
      const detailedHref =
        audience === 'admin'
          ? pack.admin_doc_hrefs.detailed_report
          : audience === 'student'
            ? pack.documents.detailed_report.href
            : `${reviewHref}${reviewHref.includes('?') ? '&' : '?'}doc=report`;
      if (!reviewHref) return;
      await this.mailService.sendReportPackagePublished({
        to: email,
        audience,
        projectTitle,
        studentName,
        reviewHref,
        flashHref,
        detailedHref,
        analysisHref,
        includeAnalysis: includeAnalysis && pack.analysis_attached,
        evidenceCount: pack.documents.evidence.count,
      });
    };

    await send(full.student?.email || '', 'student');
    await send(
      this.resolveReportFacultyEmail(full, full.opportunity),
      'faculty',
    );
    await send(this.resolveReportPartnerEmail(full.opportunity), 'partner');
    for (const email of await this.resolveReportUniversityEmails(full)) {
      await send(email, 'university');
    }

    const adminFromConfig =
      typeof this.mailService.getAdminReviewEmails === 'function'
        ? this.mailService.getAdminReviewEmails()
        : [];
    for (const email of adminFromConfig || []) {
      await send(email, 'admin');
    }
    if (typeof this.usersRepository.find === 'function') {
      const admins = await this.usersRepository.find({
        where: { role: UserRole.SUPER_ADMIN },
      });
      for (const admin of admins || []) {
        await send(admin.email, 'admin');
      }
    }

    // The same people get an in-app notice that links straight to their approved-package screen
    // (the e-mail alone was easy to miss and had no dashboard entry point).
    await this.notifyStakeholdersPackagePublishedInApp(full, pack, {
      projectTitle,
      studentName,
    });

    // Team Lead brief: external resource contributors get their appreciation email + certificate
    // once the report is published (exactly once per contribution; never blocks the package mail).
    if (this.resourceContributorsService) {
      try {
        const ack = await this.resourceContributorsService.acknowledgeReport(
          full.id,
        );
        if (ack.sent || ack.failed) {
          this.logger.log(
            `Contributor acknowledgements for report ${full.id}: sent ${ack.sent}, failed ${ack.failed}, already ${ack.already}`,
          );
        }
      } catch (error) {
        this.logger.warn(
          `Contributor acknowledgements failed for report ${full.id}: ${(error as Error)?.message}`,
        );
      }
    }
  }

  private institutionKey(value: unknown): string {
    return stringifyLoose(value || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  }

  /** University accounts whose institution matches the student's (the report's observers). */
  private async resolveReportUniversityUsers(report: StudentReport) {
    const studentUni = this.institutionKey(
      report.student?.university || report.student?.institution,
    );
    if (!studentUni || typeof this.usersRepository.find !== 'function')
      return [];
    const rows = await this.usersRepository.find({
      where: { role: UserRole.UNIVERSITY },
    });
    return (rows || []).filter((row) => {
      const uni = this.institutionKey(row.university || row.institution);
      return uni && uni === studentUni;
    });
  }

  private async resolveReportUniversityEmails(
    report: StudentReport,
  ): Promise<string[]> {
    return (await this.resolveReportUniversityUsers(report))
      .map((row) => this.normalizeEmail(row.email))
      .filter((email) => email.includes('@'));
  }

  /**
   * In-app "Impact Package published" notices with a link, one per connected stakeholder:
   * student, assigned faculty, named partner / NGO and the university observers. Never throws
   * and never blocks the e-mail package.
   */
  private async notifyStakeholdersPackagePublishedInApp(
    full: StudentReport,
    pack: ReportReviewPackage,
    input: { projectTitle: string; studentName: string },
  ): Promise<void> {
    if (!this.notificationsService) return;
    const notices = buildReportPackageNotices(pack, input);
    const userIdByEmail = async (raw: string): Promise<string | null> => {
      const email = this.normalizeEmail(raw);
      if (
        !email ||
        !email.includes('@') ||
        typeof this.usersRepository.findOne !== 'function'
      ) {
        return null;
      }
      try {
        const user = await this.usersRepository.findOne({ where: { email } });
        return user?.id ? String(user.id) : null;
      } catch {
        return null;
      }
    };
    const recipients: Array<{
      audience: (typeof notices)[number]['audience'];
      userId: string;
    }> = [];
    try {
      if (full.student?.id) {
        recipients.push({
          audience: 'student',
          userId: String(full.student.id),
        });
      }
      const facultyId =
        full.faculty?.id ||
        full.facultyId ||
        (await userIdByEmail(
          this.resolveReportFacultyEmail(full, full.opportunity),
        ));
      if (facultyId) {
        recipients.push({ audience: 'faculty', userId: String(facultyId) });
      }
      const partnerId = await userIdByEmail(
        this.resolveReportPartnerEmail(full.opportunity),
      );
      if (partnerId)
        recipients.push({ audience: 'partner', userId: partnerId });
      for (const uni of await this.resolveReportUniversityUsers(full)) {
        if (uni?.id) {
          recipients.push({ audience: 'university', userId: String(uni.id) });
        }
      }
    } catch (error) {
      this.logger.warn(
        `Could not resolve in-app package recipients for report ${full.id}: ${(error as Error)?.message}`,
      );
    }
    const seen = new Set<string>();
    for (const recipient of recipients) {
      const key = `${recipient.audience}:${recipient.userId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const notice = notices.find((n) => n.audience === recipient.audience);
      if (!notice) continue;
      try {
        await this.notificationsService.createNotification(recipient.userId, {
          type: 'approval',
          title: notice.title,
          message: notice.message,
          link: notice.link,
        });
      } catch (error) {
        this.logger.warn(
          `In-app package notice (${recipient.audience}) failed for report ${full.id}: ${(error as Error)?.message}`,
        );
      }
    }
  }

  /**
   * Resend the Faculty (or CIEL PK) report-review email. Does not change report status.
   */
  async remindReportReviewer(userId: string, reportId: string) {
    const report = await this.studentReportsRepository.findOne({
      where: { id: reportId },
      relations: ['student', 'faculty', 'opportunity'],
    });
    if (!report) throw new NotFoundException('Report not found');

    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user)
      throw new ForbiddenException('You do not have access to this report');

    const projectKey = report.opportunityId || report.project_id || '';
    const enrollment = this.looksLikeUuid(projectKey)
      ? await findPreferredProjectEnrollment(
          this.participantRepository,
          userId,
          projectKey,
        )
      : null;
    const callerEmail = this.normalizeEmail(user.email);
    const facultyEmail = this.resolveReportFacultyEmail(
      report,
      report.opportunity,
    );
    const partnerEmail = this.resolveReportPartnerEmail(report.opportunity);
    const isLead = report.studentId === userId;
    // A teammate is someone on the SAME team (or application) as the report owner. Any other
    // student enrolled on the project must not be able to mail reviewers about this report, nor see
    // the lead's e-mail in the reminder reply.
    let isTeammate = false;
    if (enrollment && !isLead && this.looksLikeUuid(projectKey)) {
      const ownerSeat = await findPreferredProjectEnrollment(
        this.participantRepository,
        report.studentId,
        projectKey,
      );
      const myTeam = String(enrollment.teamId || '').trim();
      const ownerTeam = String(ownerSeat?.teamId || '').trim();
      const myApp = String(enrollment.applicationId || '').trim();
      const ownerApp = String(ownerSeat?.applicationId || '').trim();
      isTeammate =
        (!!myTeam && myTeam === ownerTeam) || (!!myApp && myApp === ownerApp);
    }
    const isNamedFaculty = !!facultyEmail && facultyEmail === callerEmail;
    const isNamedPartner = !!partnerEmail && partnerEmail === callerEmail;
    const isAdmin = user.role === UserRole.SUPER_ADMIN;
    const isUniversity =
      user.role === UserRole.UNIVERSITY &&
      (() => {
        const callerUni = this.normalizeEmail(
          user.university || user.institution || '',
        );
        const studentUni = this.normalizeEmail(
          report.student?.university || report.student?.institution || '',
        );
        return !!callerUni && !!studentUni && callerUni === studentUni;
      })();
    if (
      !isLead &&
      !isTeammate &&
      !isNamedFaculty &&
      !isNamedPartner &&
      !isAdmin &&
      !isUniversity
    ) {
      throw new ForbiddenException('You do not have access to this report');
    }

    const st = String(report.status || '').toLowerCase();
    const fac = String(report.faculty_status || '').toLowerCase();
    if (st === 'draft' || st === 'continue') {
      throw new BadRequestException(
        'This report is still a draft. Reminders are for submitted review.',
      );
    }
    if (st === 'rejected' || fac === 'rejected') {
      throw new BadRequestException(
        'This report was rejected. No further review reminder is needed.',
      );
    }

    const projectTitle =
      report.opportunity?.title ||
      report.project_id ||
      'Community Service report';
    const teamLeadName = report.student?.name || 'Team Lead';

    if (fac.includes('revision') || st === 'revision') {
      const leadEmail = this.normalizeEmail(report.student?.email);
      if (!leadEmail) {
        throw new BadRequestException(
          'No team lead email is saved on this report.',
        );
      }
      await this.mailService.sendStudentImpactReportFacultyDecision(
        leadEmail,
        teamLeadName.split(/\s+/)[0] || 'Team',
        projectTitle,
        'revision_requested',
        report.faculty_remarks ||
          'Please continue the shared report. Only the Team Lead can resubmit.',
      );
      return {
        success: true,
        sent_to: 'student',
        message: `Reminder sent to ${leadEmail}.`,
      };
    }

    // Every submitted report is reviewed by CIEL PK Admin (Faculty is read-only), so a reminder always
    // goes to the admin review inbox — never to a Faculty "approval" email that nobody can act on.
    {
      const pack = (report.review_package ||
        {}) as Partial<ReportReviewPackage>;
      await this.mailService.sendAdminStudentReportSubmitted(
        projectTitle,
        report.opportunityId || '',
        report.id,
        teamLeadName,
        {
          reviewHref: pack.admin_review_href,
          analyserHref: pack.ai_analyser_href,
          flashHref:
            pack.admin_doc_hrefs?.flashcard || pack.documents?.flashcard?.href,
          detailedHref:
            pack.admin_doc_hrefs?.detailed_report ||
            pack.documents?.detailed_report?.href,
          evidenceCount: pack.documents?.evidence?.count,
        },
      );
      return {
        success: true,
        sent_to: 'admin',
        message:
          'CIEL PK has been reminded that this report is awaiting review.',
      };
    }
  }

  async createReport(
    studentId: string,
    dto: unknown,
    files: unknown[],
    forceSubmit = false,
  ) {
    // Parse form data and convert dot notation to nested objects
    const parsedData = this.parseFormData(dto);
    const shouldSubmit = this.resolveSubmitIntent(parsedData, forceSubmit);

    // Determine the opportunity ID from parsed data
    const opportunityIdFromDto =
      parsedData.opportunityId || parsedData.project_id;

    let opportunityForPolicy: Opportunity | null = null;
    if (opportunityIdFromDto) {
      opportunityForPolicy = await this.opportunitiesRepository.findOne({
        where: { id: opportunityIdFromDto },
      });
      if (!opportunityForPolicy) {
        throw new NotFoundException('Opportunity not found');
      }
      this.assertStudentOpportunityReportableForWrite(opportunityForPolicy);
      this.assertReportingWindowOpen(opportunityForPolicy);
      await this.assertStudentEnrolledToStartReport(
        studentId,
        opportunityForPolicy,
      );
      const policyTimeline =
        opportunityForPolicy?.timeline as OpportunityTimelineLike;
      if (policyTimeline?.type === 'flexible') {
        const startDate = new Date(policyTimeline.start_date as string);
        const endDate = new Date(policyTimeline.end_date as string);
        const diffMonths =
          (endDate.getFullYear() - startDate.getFullYear()) * 12 +
          (endDate.getMonth() - startDate.getMonth());

        if (diffMonths > 4) {
          console.warn(
            `[Policy] Flexible project ${opportunityForPolicy.id} exceeds 4-month window: ${diffMonths} months.`,
          );
        }
      }
    }

    if (shouldSubmit && !opportunityForPolicy) {
      // Every submit gate (live check, report window, enrolment, team lead, per-member hours) hangs
      // off the opportunity, so a submit that cannot resolve one must not skip them.
      throw new BadRequestException(
        'This report is not linked to a valid project. Open it from your project page and submit again.',
      );
    }

    if (opportunityIdFromDto) {
      await this.assertTeamLeadMayWriteReport(studentId, opportunityIdFromDto);
    }

    const reportOwnerId = opportunityIdFromDto
      ? await this.resolveTeamReportOwnerStudentId(
          studentId,
          String(opportunityIdFromDto),
        )
      : studentId;

    // Upsert logic: Check if report already exists
    let report = await this.findExistingStudentReport(
      reportOwnerId,
      String(opportunityIdFromDto || ''),
    );
    const priorReportStatus = report?.status ?? null;

    if (report) {
      // Captured before any of the reset-to-pending mutations below so a legitimate
      // reject→edit→resubmit isn't mistaken for editing an already-finalized report.
      const wasRejectedForRevision = this.isReportRejectedForRevision(report);

      // Once a report is verified/paid, its content must not change without going back
      // through every reviewer — otherwise an already-issued certificate/award could be
      // silently inflated after the fact. The only legitimate write here is a genuine
      // reject/revision resubmit, which the block above already special-cases.
      if (
        (priorReportStatus === 'verified' || priorReportStatus === 'paid') &&
        !wasRejectedForRevision
      ) {
        throw new BadRequestException(
          'This report has already been verified and can no longer be edited.',
        );
      }

      // A report that is already submitted (under review, awaiting partner, fee under review …) is
      // locked: a second submit — double click, retry, or a crafted API call — must not overwrite
      // sections the reviewer is looking at, re-stamp the submit time or regress the status.
      // Repeating the call is harmless, so answer as the first one did.
      if (
        shouldSubmit &&
        !wasRejectedForRevision &&
        String(priorReportStatus || '').toLowerCase() === 'rejected'
      ) {
        throw new BadRequestException(
          'This report was rejected by CIEL PK Admin and cannot be submitted again.',
        );
      }

      if (
        shouldSubmit &&
        !wasRejectedForRevision &&
        !['draft', 'continue', ''].includes(
          String(priorReportStatus || '').toLowerCase(),
        )
      ) {
        await this.syncReportProjectKeys(report);
        return {
          success: true,
          message: 'This report has already been submitted and is locked.',
          data: {
            report_id: report.id,
            ...this.reportVerificationPayload(report),
            project_id: report.project_id,
            submitted_at: report.submission_date,
            report_submitted_at: report.reportSubmittedAt,
            partner_approved_at: report.partnerApprovedAt,
            admin_approved_at: report.adminApprovedAt,
            status: report.status,
            already_submitted: true,
          },
        };
      }

      // Update existing report
      if (shouldSubmit) {
        if (wasRejectedForRevision) {
          // Clearing the old rejection notes alongside the status reset matters: without it,
          // a leftover admin_feedback/faculty_remarks string from the prior rejection keeps
          // reading as "still rejected" to any consumer that classifies by remark text (e.g.
          // the faculty console's decisionFromFacultyRecord) even though the status columns
          // below have already correctly reset to 'pending'.
          if (String(report.admin_status || '').toLowerCase() === 'rejected') {
            report.admin_feedback = '';
          }
          report.admin_status = 'pending';
          if (
            String(report.partner_status || '').toLowerCase() === 'rejected'
          ) {
            report.partner_status = 'pending';
          }
          if (
            this.isFacultyRevisionRequested(report.faculty_status) ||
            String(report.faculty_status || '').toLowerCase() === 'rejected'
          ) {
            report.faculty_status = 'pending';
            report.faculty_remarks = '';
          }
          report.adminApprovedAt = null;
          report.partnerApprovedAt = null;
        }
        report.status = 'submitted';
        this.applyStatusAfterStudentSubmit(report, opportunityForPolicy);
      } else if (!this.shouldKeepStudentLifecycleStatus(report)) {
        report.status = 'draft';
      } else if (wasRejectedForRevision) {
        report.status = 'revision';
      } else {
        await this.syncReportProjectKeys(report);
        return {
          success: true,
          message: 'Report saved as draft.',
          data: {
            report_id: report.id,
            ...this.reportVerificationPayload(report),
            project_id: report.project_id,
            submitted_at: report.submission_date,
            report_submitted_at: report.reportSubmittedAt,
            partner_approved_at: report.partnerApprovedAt,
            admin_approved_at: report.adminApprovedAt,
            status: report.status,
          },
        };
      }
      if (parsedData.section1) report.section1 = parsedData.section1;
      if (parsedData.section2) report.section2 = parsedData.section2;
      if (parsedData.section3) report.section3 = parsedData.section3;
      if (parsedData.section4) report.section4 = parsedData.section4;
      if (parsedData.section5) report.section5 = parsedData.section5;
      if (parsedData.section6) report.section6 = parsedData.section6;
      if (parsedData.section7) report.section7 = parsedData.section7;
      if (parsedData.section8) {
        report.section8 = persistSection8Visibility(parsedData.section8);
      }
      if (parsedData.section9) report.section9 = parsedData.section9;
      if (parsedData.section10) report.section10 = parsedData.section10;
      if (shouldSubmit) {
        report.section11 = this.mergeSubmitCiiIntoSection11(
          parsedData.section11,
          parsedData.cii_index,
        ) as StudentReport['section11'];
      } else if (parsedData.section11) {
        report.section11 = this.stripDraftCiiFromSection11(
          parsedData.section11,
        ) as StudentReport['section11'];
      }

      // If it was already validated, maybe keep it, otherwise reset to pending if re-submitting new data
      if (report.sdg_validation_status !== 'validated') {
        report.sdg_summary_stage = 'preliminary';
        report.sdg_validation_status = 'pending';
      }
    } else {
      await this.assertFacultySupervisionForNewReport(
        studentId,
        opportunityForPolicy,
      );
      // Create new report entity
      report = this.studentReportsRepository.create({
        studentId: reportOwnerId,
        opportunityId: opportunityIdFromDto,
        status: shouldSubmit ? 'submitted' : 'draft',
        section1: parsedData.section1, // Participation & Attendance
        section2: parsedData.section2, // Project Context
        section3: parsedData.section3,
        section4: parsedData.section4,
        section5: parsedData.section5,
        section6: parsedData.section6,
        section7: parsedData.section7,
        section8: persistSection8Visibility(parsedData.section8),
        section9: parsedData.section9,
        section10: parsedData.section10,
        section11: (shouldSubmit
          ? this.mergeSubmitCiiIntoSection11(
              parsedData.section11,
              parsedData.cii_index,
            )
          : this.stripDraftCiiFromSection11(
              parsedData.section11,
            )) as StudentReport['section11'],
        sdg_summary_stage: 'preliminary',
        sdg_validation_status: 'pending',
      });
    }

    // Sync Section 3 (SDG Mapping)
    this.syncSection3Metadata(report, parsedData.section3);

    // Sync Summary Fields (Section 2)
    // Re-generate in backend to ensure consistency
    const opportunityForSummary =
      opportunityForPolicy && opportunityForPolicy.id === report.opportunityId
        ? opportunityForPolicy
        : report.opportunityId
          ? await this.opportunitiesRepository.findOne({
              where: { id: report.opportunityId },
            })
          : null;

    report.problem_category = this.classifyProblem(
      report.section2?.problem_statement,
    );
    report.primary_beneficiary = this.detectBeneficiary(
      report.section2?.problem_statement,
    );
    report.baseline_evidence_source = this.formatBaselineEvidenceSource(
      report.section2,
    );
    report.discipline_alignment =
      report.section2?.discipline || 'Not specified';

    report.summary_text_generated = this.generateSection2Summary(
      report,
      opportunityForSummary || undefined,
    );
    if (report.section2) {
      report.section2.summary_text = report.summary_text_generated;
      report.section2.problem_category = report.problem_category;
      report.section2.primary_beneficiary = report.primary_beneficiary;
    }

    // Point 3 Clean Up: Ensure team_members is not stored in the JSON blob
    if (report.section1 && report.section1.team_members) {
      delete report.section1.team_members;
    }

    // Handle Faculty Assignment if faculty email is provided in Section 1
    if (report.section1?.faculty_supervisor_email) {
      // Link only: the invite email goes out after a successful submit, not on every autosave
      // or on a submit that is about to be rejected.
      await this.handleFacultyAssignment(
        report,
        report.section1.faculty_supervisor_email,
        false,
      );
    }

    if (shouldSubmit) {
      await this.assertTeamLeadMaySubmitReport(studentId, opportunityIdFromDto);
      const validationIssues = validateReportSectionsForSubmit({
        section1: report.section1,
        section2: report.section2,
        section3: report.section3,
        section4: report.section4,
        section5: report.section5,
        section6: report.section6,
        section7: report.section7,
        section8: report.section8,
        section9: report.section9,
        section10: report.section10,
        section11: report.section11,
        evidence_urls: Array.isArray(
          (report.section8 as { evidence_files?: string[] })?.evidence_files,
        )
          ? (report.section8 as { evidence_files?: string[] }).evidence_files
          : [],
      });
      if (validationIssues.length) {
        throw new BadRequestException({
          message:
            'Report cannot be submitted until required sections are complete.',
          validation_issues: validationIssues,
        });
      }
      if (opportunityIdFromDto) {
        const requiredHoursPerStudent = requiredHoursPerStudentFromOpportunity(
          opportunityForSummary,
        );
        await this.assertEveryTeamMemberMetRequiredHours(
          String(opportunityIdFromDto),
          requiredHoursPerStudent,
          reportOwnerId,
          [report.project_id, opportunityForSummary?.id].filter(
            (id): id is string =>
              Boolean(id && String(id) !== String(opportunityIdFromDto)),
          ),
        );
      }
    }

    if (shouldSubmit) {
      const submitStamp = new Date();
      report.reportSubmittedAt = submitStamp;
      report.submission_date = submitStamp;
      if (report.status === 'submitted') {
        this.applyStatusAfterStudentSubmit(
          report,
          opportunityForPolicy || opportunityForSummary,
        );
      }
    }

    await this.syncReportProjectKeys(report);

    // Save report to get ID (verification_public_slug filled in entity @BeforeInsert/@BeforeUpdate)
    await this.studentReportsRepository.save(report);

    // Public id (CIEL-BNU-2026-0421) — issued once, on the first real submit; a draft or a
    // resubmit never changes it.
    if (shouldSubmit) {
      await this.recordIds?.stampOnto('community_engagement', report, {
        at: report.reportSubmittedAt ?? undefined,
      });
    }

    // Save files if any
    if (files && files.length > 0) {
      const filePaths = await this.saveFiles(
        files as Express.Multer.File[],
        report.id,
      );

      // Update report with file paths
      this.updateReportWithFilePaths(report, filePaths);
      await this.studentReportsRepository.save(report);
    }

    if (shouldSubmit) {
      try {
        report.review_package = buildReportReviewPackage(
          report,
          this.configService.get<string>('FRONTEND_URL') ||
            this.configService.get<string>('APP_URL') ||
            '',
        ) as unknown as StudentReport['review_package'];
        await this.studentReportsRepository.save(report);
      } catch (error) {
        this.logger.error(
          `Failed to build review package for report ${report.id}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }

    if (
      shouldSubmit &&
      !report.facultyId &&
      report.section1?.faculty_supervisor_email
    ) {
      await this.handleFacultyAssignment(
        report,
        report.section1.faculty_supervisor_email,
      );
    }

    const skipAdminSubmitNotify = new Set([
      'submitted',
      'partner_verified',
      'payment_pending',
      'payment_under_review',
      'verified',
      'paid',
    ]);
    const shouldEmailAdminSubmit =
      shouldSubmit &&
      (priorReportStatus == null ||
        !skipAdminSubmitNotify.has(priorReportStatus));
    if (shouldEmailAdminSubmit) {
      const oppForTitle = opportunityForPolicy || opportunityForSummary;
      const projectTitle =
        oppForTitle?.title || report.project_id || 'Student project';
      const student = await this.usersRepository.findOne({
        where: { id: studentId },
      });
      const pack = (report.review_package ||
        {}) as Partial<ReportReviewPackage>;
      void this.mailService
        .sendAdminStudentReportSubmitted(
          projectTitle,
          report.opportunityId || opportunityIdFromDto || '',
          report.id,
          student?.name || 'Student',
          {
            reviewHref: pack.admin_review_href,
            analyserHref: pack.ai_analyser_href,
            flashHref:
              pack.admin_doc_hrefs?.flashcard ||
              pack.documents?.flashcard?.href,
            detailedHref:
              pack.admin_doc_hrefs?.detailed_report ||
              pack.documents?.detailed_report?.href,
            evidenceCount: pack.documents?.evidence?.count,
          },
        )
        .catch(() => undefined);
      // The faculty supervisor reviews first: tell them the report is waiting (email + in-app),
      // not only CIEL PK. Best effort — never blocks the submission.
      void this.notifyFacultyReportSubmitted(report, {
        projectTitle,
        publicCode: oppForTitle
          ? communityServicePublicCode(oppForTitle.id, oppForTitle.createdAt)
          : null,
        studentName: student?.name || 'Student',
        resubmitted: priorReportStatus != null,
      }).catch(() => undefined);
    }

    const submitOpportunity =
      opportunityForPolicy ||
      opportunityForSummary ||
      report.opportunity ||
      null;
    const privateCandidate = isPrivateCandidateOpportunity(submitOpportunity);

    return {
      success: true,
      message: shouldSubmit
        ? 'Report submitted successfully.'
        : 'Report saved as draft.',
      data: {
        report_id: report.id,
        ...this.reportVerificationPayload(report),
        project_id: report.project_id,
        submitted_at: report.submission_date,
        report_submitted_at: report.reportSubmittedAt,
        partner_approved_at: report.partnerApprovedAt,
        admin_approved_at: report.adminApprovedAt,
        status: report.status,
        private_candidate: privateCandidate,
        review_route: reviewRouteForOpportunity(submitOpportunity),
      },
    };
  }

  async saveDraft(studentId: string, dto: unknown, files: unknown[]) {
    const parsedData = this.parseFormData(dto);
    const opportunityId = String(
      parsedData.opportunityId || parsedData.project_id || '',
    ).trim();

    if (opportunityId) {
      const opp = await this.opportunitiesRepository.findOne({
        where: { id: opportunityId },
      });
      if (!opp) {
        throw new NotFoundException('Opportunity not found');
      }
      this.assertStudentOpportunityReportableForWrite(opp);
      this.assertReportingWindowOpen(opp);
      await this.assertStudentEnrolledToStartReport(studentId, opp);
      await this.assertTeamLeadMayWriteReport(studentId, opportunityId);
    }

    const reportOwnerId = opportunityId
      ? await this.resolveTeamReportOwnerStudentId(studentId, opportunityId)
      : studentId;

    let report = await this.findExistingStudentReport(
      reportOwnerId,
      opportunityId ||
        String(parsedData.opportunityId || parsedData.project_id || ''),
    );

    if (report) {
      const priorReportStatus = report.status;
      const wasRejectedForRevision = this.isReportRejectedForRevision(report);
      if (
        (priorReportStatus === 'verified' || priorReportStatus === 'paid') &&
        !wasRejectedForRevision
      ) {
        throw new BadRequestException(
          'This report has already been verified and can no longer be edited.',
        );
      }
      if (!this.shouldKeepStudentLifecycleStatus(report)) {
        report.status = 'draft';
      } else if (wasRejectedForRevision) {
        report.status = 'revision';
      } else {
        return {
          success: true,
          message: 'Draft saved successfully.',
          data: {
            draft_id: report.id,
            report_id: report.id,
            ...this.reportVerificationPayload(report),
            last_saved: report.updatedAt,
          },
        };
      }
      if (parsedData.project_id) report.project_id = parsedData.project_id;
      if (parsedData.section1) report.section1 = parsedData.section1;
      if (parsedData.section2) report.section2 = parsedData.section2;
      if (parsedData.section3) report.section3 = parsedData.section3;
      if (parsedData.section4) report.section4 = parsedData.section4;
      if (parsedData.section5) report.section5 = parsedData.section5;
      if (parsedData.section6) report.section6 = parsedData.section6;
      if (parsedData.section7) report.section7 = parsedData.section7;
      if (parsedData.section8) {
        report.section8 = persistSection8Visibility(parsedData.section8);
      }
      if (parsedData.section9) report.section9 = parsedData.section9;
      if (parsedData.section10) report.section10 = parsedData.section10;
      if (parsedData.section11)
        report.section11 = this.stripDraftCiiFromSection11(
          parsedData.section11,
        ) as StudentReport['section11'];
    } else {
      if (opportunityId) {
        await this.assertFacultySupervisionForNewReport(
          studentId,
          await this.opportunitiesRepository.findOne({
            where: { id: opportunityId },
          }),
        );
      }
      report = this.studentReportsRepository.create({
        studentId: reportOwnerId,
        project_id: parsedData.project_id,
        opportunityId: parsedData.opportunityId,
        status: 'draft',
        section1: parsedData.section1,
        section2: parsedData.section2,
        section3: parsedData.section3,
        section4: parsedData.section4,
        section5: parsedData.section5,
        section6: parsedData.section6,
        section7: parsedData.section7,
        section8: persistSection8Visibility(parsedData.section8),
        section9: parsedData.section9,
        section10: parsedData.section10,
        section11: this.stripDraftCiiFromSection11(parsedData.section11),
      });
    }

    // Point 3 Clean Up: Ensure team_members is not stored in the JSON blob
    if (report.section1 && report.section1.team_members) {
      delete report.section1.team_members;
    }

    // Handle Faculty Assignment if faculty email is provided in Section 1.
    // Link only: the invite email goes out on a successful submit, never on every autosave.
    if (report.section1?.faculty_supervisor_email) {
      await this.handleFacultyAssignment(
        report,
        report.section1.faculty_supervisor_email,
        false,
      );
    }

    if (parsedData.section3) {
      this.syncSection3Metadata(report, parsedData.section3);
    }

    await this.syncReportProjectKeys(report);

    await this.studentReportsRepository.save(report);

    if (files && files.length > 0) {
      const filePaths = await this.saveFiles(
        files as Express.Multer.File[],
        report.id,
      );
      this.updateReportWithFilePaths(report, filePaths);
      await this.studentReportsRepository.save(report);
    }

    return {
      success: true,
      message: 'Draft saved successfully.',
      data: {
        draft_id: report.id,
        report_id: report.id,
        ...this.reportVerificationPayload(report),
        last_saved: report.updatedAt,
      },
    };
  }

  /**
   * Partner / NGO / university listing rows: same release rule as the detail path. CII is the
   * redacted subset (never raw anchors/AI notes/integrity checks, and never released before an
   * Admin lock — v4.5 has no pre-lock provisional release), independent AI analyses are dropped,
   * and evidence file links are removed (lists never need them; the detail endpoint applies the
   * per-role sharing matrix).
   */
  private static restrictListingForExternalViewer<
    T extends Record<string, any>,
  >(row: T): T {
    if (row.is_submitted === false) {
      // Not submitted yet: reviewers see progress only, never answers or scores.
      return redactDraftRowForNonAdmin(row) as T;
    }
    const wrapped = StudentReportsService.redactCiiV45ForExternalViewer({
      data: {
        ciiV45: row.ciiV45 as unknown,
        ciiV45Lock: row.ciiV45Lock as unknown,
      },
    });
    const pkg = row.review_package as
      | { documents?: { evidence?: Record<string, unknown> } }
      | null
      | undefined;
    const review_package: unknown = pkg?.documents?.evidence
      ? {
          ...pkg,
          documents: {
            ...pkg.documents,
            evidence: { ...pkg.documents.evidence, count: 0, files: [] },
          },
        }
      : (row.review_package as unknown);
    return {
      ...row,
      ciiV45: wrapped.data?.ciiV45 ?? null,
      ciiV45Lock: wrapped.data?.ciiV45Lock ?? null,
      independentAiAnalyses: null,
      review_package,
    };
  }

  async findAll(
    query: unknown,
    options: { partnerView?: boolean; linkedOpportunityIds?: string[] } = {},
  ) {
    const listQuery = query as ReportListQuery;
    const {
      status,
      organizationId,
      studentId,
      page = 1,
      limit = 10,
    } = listQuery;
    const limitNum =
      typeof limit === 'number'
        ? limit
        : Math.max(1, parseInt(String(limit), 10) || 10);
    const pageNum =
      typeof page === 'number'
        ? page
        : Math.max(1, parseInt(String(page), 10) || 1);
    const skip = (pageNum - 1) * limitNum;

    if (studentId) {
      let rows = await this.loadMergedReportEntitiesForStudent(studentId);
      if (organizationId) {
        rows = rows.filter(
          (r) => r.opportunity?.organizationId === organizationId,
        );
      }
      if (status) {
        rows = rows.filter((r) => r.status === status);
      }
      const total = rows.length;
      const paginated = rows.slice(skip, skip + limitNum);
      const opportunityByProjectId =
        await this.loadOpportunitiesForReports(paginated);
      return {
        success: true,
        data: paginated.map((r) =>
          this.redactUnapprovedAiScoreForStudent(
            StudentReportsService.redactCiiV45ListingForStudent(
              this.mapReportListing(r, opportunityByProjectId),
            ),
          ),
        ),
        pagination: {
          total,
          page: pageNum,
          limit: limitNum,
          total_pages: Math.max(1, Math.ceil(total / limitNum)),
        },
      };
    }

    // Partner scope: owned by the org, plus opportunities that only name the partner (email/name).
    const linkedIds = (options.linkedOpportunityIds ?? []).filter(Boolean);
    let whereClause:
      | FindOptionsWhere<StudentReport>
      | FindOptionsWhere<StudentReport>[] = {};
    if (organizationId) {
      whereClause = linkedIds.length
        ? [
            { opportunity: { organizationId } },
            { opportunity: { id: In(linkedIds) } },
          ]
        : { opportunity: { organizationId } };
    }

    let reports = await this.studentReportsRepository.find({
      where: whereClause,
      relations: ['student', 'opportunity', 'opportunity.organization'],
      order: { submission_date: 'DESC', createdAt: 'DESC' },
    });

    const includeHidden =
      listQuery?.includeHidden === true ||
      ['true', '1'].includes(
        stringifyLoose(listQuery?.includeHidden ?? '').toLowerCase(),
      );
    if (!includeHidden) {
      reports = await this.filterReportsForAdminPartnerQueue(reports);
    }

    if (organizationId) {
      const latestPayments = await this.loadLatestPaymentsForReports(reports);
      reports = reports.filter((row) => {
        const st = String(row.status || '').toLowerCase();
        if (['paid', 'partner_verified', 'verified'].includes(st)) return true;
        const key = `${row.studentId}:${(row.opportunityId || row.project_id || '').trim()}`;
        return latestPayments.get(key)?.status === PaymentStatus.APPROVED;
      });
    }

    const searchTerm = stringifyLoose(listQuery?.q ?? '')
      .trim()
      .toLowerCase();
    if (searchTerm) {
      reports = reports.filter((row) =>
        [
          row.id,
          row.student?.name,
          row.student?.email,
          row.opportunity?.title,
          row.opportunity?.organization?.name,
        ].some((v) =>
          String(v ?? '')
            .toLowerCase()
            .includes(searchTerm),
        ),
      );
    }
    const parseBound = (raw: unknown, endOfDay: boolean): number | null => {
      if (!raw) return null;
      const d = new Date(stringifyLoose(raw));
      if (Number.isNaN(d.getTime())) return null;
      if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(stringifyLoose(raw))) {
        d.setUTCHours(23, 59, 59, 999);
      }
      return d.getTime();
    };
    const fromMs = parseBound(listQuery?.dateFrom, false);
    const toMs = parseBound(listQuery?.dateTo, true);
    if (fromMs !== null || toMs !== null) {
      reports = reports.filter((row) => {
        const ms = new Date(
          row.reportSubmittedAt ?? row.submission_date ?? row.createdAt,
        ).getTime();
        if (Number.isNaN(ms)) return false;
        if (fromMs !== null && ms < fromMs) return false;
        if (toMs !== null && ms > toMs) return false;
        return true;
      });
    }

    // Per-queue counts over the full filtered set (before the status tab and pagination).
    const notYetSubmitted = new Set(['draft', 'continue', '']);
    const revisionStatuses = new Set([
      'revision',
      'revision_requested',
      'rejected',
    ]);
    const counts = { needsReview: 0, verified: 0, revision: 0, all: 0 };
    for (const row of reports) {
      const st = String(row.status || '').toLowerCase();
      counts.all += 1;
      // A retracted (closed) report keeps admin_status=approved on record but is no longer
      // published: it is history, not "verified" and not waiting for anyone.
      if (st === 'closed') continue;
      // Same classification the admin list applies client-side (isReportReturnedForRevision):
      // a legacy row can still read status=submitted while admin/partner already sent it back.
      if (revisionStatuses.has(st) || this.isReportRejectedForRevision(row)) {
        counts.revision += 1;
      } else if (
        st === 'verified' ||
        st === 'paid' ||
        row.admin_status === 'approved'
      ) {
        counts.verified += 1;
      } else if (!notYetSubmitted.has(st)) {
        counts.needsReview += 1;
      }
    }

    if (status) {
      reports = reports.filter((row) => row.status === status);
    }

    const total = reports.length;
    const paginated = reports.slice(skip, skip + limitNum);

    const opportunityByProjectId =
      await this.loadOpportunitiesForReports(paginated);
    const mapped = await this.mapReportListingsWithTeam(
      paginated,
      opportunityByProjectId,
    );
    mapped.sort((a, b) => {
      const aMs = new Date(
        a.report_submitted_at ?? a.submitted_at ?? a.submission_date ?? 0,
      ).getTime();
      const bMs = new Date(
        b.report_submitted_at ?? b.submitted_at ?? b.submission_date ?? 0,
      ).getTime();
      return bMs - aMs;
    });

    return {
      success: true,
      data: organizationId
        ? mapped.map((r) => {
            const restricted =
              StudentReportsService.restrictListingForExternalViewer(r);
            // NGO / partner receive the package without the analysis report.
            return options.partnerView
              ? StudentReportsService.stripAnalysisFromListingRow(restricted)
              : restricted;
          })
        : mapped,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        total_pages: Math.max(1, Math.ceil(total / limitNum)),
      },
      meta: { counts },
    };
  }

  /** University dashboard: reports on institution-linked opportunities, not only org-owned listings. */
  async findAllByOpportunityIds(
    opportunityIds: string[],
    query: unknown,
    options?: {
      /** University scope: drops other universities' students on shared listings. */
      restrictTo?: (rows: StudentReport[]) => Promise<StudentReport[]>;
    },
  ) {
    const { status, page = 1, limit = 10 } = query as ReportListQuery;
    const limitNum =
      typeof limit === 'number'
        ? limit
        : Math.max(1, parseInt(String(limit), 10) || 10);
    const pageNum =
      typeof page === 'number'
        ? page
        : Math.max(1, parseInt(String(page), 10) || 1);
    const skip = (pageNum - 1) * limitNum;

    if (!opportunityIds.length) {
      return {
        success: true,
        data: [],
        pagination: {
          total: 0,
          page: pageNum,
          limit: limitNum,
          total_pages: 1,
        },
      };
    }

    let reports = await this.studentReportsRepository.find({
      where: { opportunity: { id: In(opportunityIds) } },
      relations: ['student', 'opportunity', 'opportunity.organization'],
      order: { submission_date: 'DESC', createdAt: 'DESC' },
    });
    if (options?.restrictTo) reports = await options.restrictTo(reports);

    if (status) {
      const wanted = String(status).trim().toLowerCase();
      reports = reports.filter((row) => {
        const rowStatus = String(row.status ?? '')
          .trim()
          .toLowerCase();
        const faculty = String(row.faculty_status ?? '')
          .trim()
          .toLowerCase();
        if (wanted === 'approved') {
          return (
            ['approved', 'verified', 'partner_verified', 'paid'].includes(
              rowStatus,
            ) || faculty === 'approved'
          );
        }
        return rowStatus === wanted;
      });
    }

    const total = reports.length;
    const paginated = reports.slice(skip, skip + limitNum);
    const opportunityByProjectId =
      await this.loadOpportunitiesForReports(paginated);
    const mapped = await this.mapReportListingsWithTeam(
      paginated,
      opportunityByProjectId,
    );
    return {
      success: true,
      data: mapped.map((r) =>
        StudentReportsService.restrictListingForExternalViewer(r),
      ),
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        total_pages: Math.max(1, Math.ceil(total / limitNum)),
      },
    };
  }

  async findOne(id: string) {
    const report = await this.studentReportsRepository.findOne({
      where: { id },
      relations: ['student', 'opportunity'],
    });

    if (!report) {
      throw new NotFoundException('Report not found');
    }

    // A shared team report's attendance would otherwise be scoped to just the
    // report owner (report.studentId) — admin needs the whole team's logs.
    return await this.formatReportResponse(report, undefined, {
      allProjectAttendance: true,
    });
  }

  /** Same dossier payload as admin/partner detail, for role-scoped controllers that already verified access. */
  async buildDetailResponse(
    report: StudentReport,
    attendanceParticipantStudentId?: string,
    options?: {
      allProjectAttendance?: boolean;
      evidenceViewer?: EvidenceViewerRole;
    },
  ) {
    const response = await this.formatReportResponse(
      report,
      attendanceParticipantStudentId,
      options,
    );
    return options?.evidenceViewer
      ? applyEvidenceAccess(response, options.evidenceViewer)
      : response;
  }

  /**
   * Partner / university report dossier. Owned-organisation access is the review path; a university
   * dashboard ALSO lists reports on institution-linked opportunities it does not own
   * (`findAllByOpportunityIds`), so those must be openable read-only. `viewer_can_review` tells the
   * UI whether Approve / Reject will actually be honoured by `verifyReport`.
   */
  async findOneForPartner(
    id: string,
    organizationId: string,
    options?: {
      universityScopeOpportunityIds?: string[];
      /** University scope: the report must belong to one of the university's students. */
      universityReportScope?: (report: StudentReport) => Promise<boolean>;
      /** Opportunities that name this partner by email/name (read-only, never review). */
      partnerLinkedOpportunityIds?: string[];
      viewerRole?: string;
    },
  ) {
    const report = await this.studentReportsRepository.findOne({
      where: { id },
      relations: ['student', 'opportunity'],
    });

    if (!report) {
      throw new NotFoundException('Report not found');
    }

    const ownsOpportunity =
      !!organizationId && report.opportunity?.organizationId === organizationId;
    const oppId = report.opportunity?.id ?? report.opportunityId;
    const inUniversityScope =
      !!oppId &&
      (options?.universityScopeOpportunityIds ?? []).includes(oppId) &&
      (!options?.universityReportScope ||
        (await options.universityReportScope(report)));
    const linkedToPartner =
      !!oppId && (options?.partnerLinkedOpportunityIds ?? []).includes(oppId);
    if (!ownsOpportunity && !inUniversityScope && !linkedToPartner) {
      throw new ForbiddenException(
        'You can only access reports linked to your organization',
      );
    }

    // Same reasoning as findOne (admin) above — a partner reviewing a team's
    // report must see every member's logged hours, not just the owner's.
    // Reports open for review only after the student submits; before that only Admin may open.
    if (!isReportSubmittedStatus(report.status, report.reportSubmittedAt)) {
      throw new ForbiddenException(
        'This report has not been submitted yet. Only CIEL PK Admin can open a report in progress.',
      );
    }

    const viewerRole = String(options?.viewerRole || '').toLowerCase();
    // One rule for partner, NGO, corporate AND university: the package opens only after CIEL PK
    // Admin has accepted the report. Before that every stakeholder sees the status row only.
    if (!isReportPackageReleased(report)) {
      throw new ForbiddenException(REPORT_PACKAGE_LOCKED_MESSAGE);
    }

    // Evidence links follow the project-level sharing rule: University / Faculty may view
    // Restricted as read-only; Partner / NGO / corporate never (unless the project is Public).
    const evidenceRole: EvidenceViewerRole =
      viewerRole === 'university' ? 'university' : 'partner';
    const formatted = applyEvidenceAccess(
      StudentReportsService.redactCiiV45ForExternalViewer(
        await this.formatReportResponse(report, undefined, {
          allProjectAttendance: true,
        }),
      ),
      evidenceRole,
    );
    const response =
      evidenceRole === 'partner'
        ? StudentReportsService.stripAnalysisReportForPartner(formatted)
        : formatted;
    return response?.data
      ? {
          ...response,
          data: { ...response.data, viewer_can_review: ownsOpportunity },
        }
      : response;
  }

  /** Analyser internals that must never reach NGO / partner viewers. Score/badge stay on the flashcard. */
  private static stripAnalysisScalarsForPartner<T extends Record<string, any>>(
    row: T,
  ): T {
    const out: Record<string, unknown> = { ...row };
    if (out.section11 && typeof out.section11 === 'object') {
      const rest: Record<string, unknown> = {
        ...(out.section11 as Record<string, unknown>),
      };
      delete rest.cii_index;
      delete rest.ciiIndex;
      delete rest.ai_generated_impact_score;
      delete rest.institutional_alignment_score;
      delete rest.verified_narrative;
      delete rest.audit_meta;
      delete rest.summary_text;
      out.section11 = rest;
    }
    const pkg = out.review_package as
      | Record<string, unknown>
      | null
      | undefined;
    if (pkg && typeof pkg === 'object') {
      const pkgRest: Record<string, unknown> = { ...pkg };
      delete pkgRest.ai_analyser_href;
      delete pkgRest.analysis_hrefs;
      delete pkgRest.admin_review_href;
      delete pkgRest.admin_doc_hrefs;
      out.review_package = pkgRest;
    }
    return out as T;
  }

  /** Listing-row twin of stripAnalysisReportForPartner. Keeps redacted CII score/badge for flashcards. */
  private static stripAnalysisFromListingRow<T extends Record<string, any>>(
    row: T,
  ): T {
    const pkg = row.review_package as
      | { documents?: Record<string, unknown>; analysis_attached?: boolean }
      | null
      | undefined;
    return StudentReportsService.stripAnalysisScalarsForPartner({
      ...row,
      independentAiAnalyses: null,
      review_package: pkg
        ? {
            ...pkg,
            analysis_attached: false,
            documents: pkg.documents
              ? { ...pkg.documents, analysis_report: null }
              : pkg.documents,
          }
        : pkg,
    });
  }

  /** NGO / partner receive the student Impact Package without the CII analysis report. */
  private static stripAnalysisReportForPartner<
    T extends { data?: Record<string, unknown> },
  >(response: T): T {
    const data = response?.data;
    if (!data) return response;
    const pkg = data.review_package as
      | { documents?: Record<string, unknown>; analysis_attached?: boolean }
      | null
      | undefined;
    return {
      ...response,
      data: StudentReportsService.stripAnalysisScalarsForPartner({
        ...data,
        independentAiAnalyses: null,
        review_package: pkg
          ? {
              ...pkg,
              analysis_attached: false,
              documents: pkg.documents
                ? { ...pkg.documents, analysis_report: null }
                : pkg.documents,
            }
          : pkg,
      }),
    };
  }

  async findOneByOpportunityOrId(id: string, studentId: string) {
    // Claim OTP email seats before any enrollment / shared-report lookup.
    await this.claimUnlinkedParticipationsByEmail(studentId);

    // Try finding by primary key (Report ID) first
    let report = await this.studentReportsRepository.findOne({
      where: { id, studentId },
      relations: ['student', 'opportunity'],
    });

    let attendanceParticipantId = studentId;

    if (!report && this.looksLikeUuid(id)) {
      const byPk = await this.studentReportsRepository.findOne({
        where: { id },
        relations: ['student', 'opportunity'],
      });
      if (byPk && (await this.participantMayAccessReport(studentId, byPk))) {
        report = byPk;
      }
    }

    if (!report) {
      report = await this.studentReportsRepository.findOne({
        where: { verificationPublicSlug: id, studentId },
        relations: ['student', 'opportunity'],
      });
    }

    if (!report) {
      const bySlugOnly = await this.studentReportsRepository.findOne({
        where: { verificationPublicSlug: id },
        relations: ['student', 'opportunity'],
      });
      if (
        bySlugOnly &&
        (await this.participantMayAccessReport(studentId, bySlugOnly))
      ) {
        report = bySlugOnly;
      }
    }

    // If not found, resolve canonical team report or own row by opportunityId / project_id
    if (!report) {
      const resolved = await this.resolveReportRecordForParticipantRead(
        studentId,
        id,
      );
      report = resolved.report;
      attendanceParticipantId = resolved.attendanceStudentId;
    }

    if (report) {
      // This is one shared row per team — every team member (lead or not)
      // must see the whole team's logged hours here, not just their own,
      // or a teammate's logged sessions silently never appear to anyone else.
      const studentView = StudentReportsService.redactSection11ScoreForStudent(
        StudentReportsService.redactCiiV45ForExternalViewer(
          await this.formatReportResponse(report, attendanceParticipantId, {
            allProjectAttendance: true,
            teamAttendanceOnly: true,
          }),
        ),
      );
      return studentView?.data
        ? {
            ...studentView,
            data: StudentReportsService.withholdAnalysisUntilAdminApproved(
              studentView.data as Record<string, any>,
            ),
          }
        : studentView;
    }

    // If no report found, check for an application to pre-populate
    let application = await findPreferredProjectEnrollment(
      this.participantRepository,
      studentId,
      id,
    );
    if (!application && this.looksLikeUuid(String(id).trim())) {
      if (await this.healApprovedSeat(studentId, String(id).trim())) {
        application = await findPreferredProjectEnrollment(
          this.participantRepository,
          studentId,
          id,
        );
      }
    }

    if (application) {
      const studentProfile = await this.usersRepository.findOne({
        where: { id: studentId },
      });
      const roster =
        await this.engagementService.getProjectTeamForReportDossier(id);
      const isTeam = enrollmentLooksLikeTeam(application);
      const canonicalLeadId = isTeam
        ? await resolveCanonicalLeadStudentIdForViewer(
            this.participantRepository,
            id,
            application,
          )
        : null;
      const leadProfile =
        canonicalLeadId && canonicalLeadId !== studentId
          ? await this.usersRepository.findOne({
              where: { id: canonicalLeadId },
            })
          : studentProfile;
      const viewerIsLead =
        !isTeam ||
        application.isTeamLead === true ||
        studentId === canonicalLeadId;
      const teamId = (application.teamId || '').trim();
      const applicationId = (application.applicationId || '').trim();
      const scopedRoster = this.scopeRosterToAuthorTeam(
        Array.isArray(roster) ? roster : [],
        { teamId, applicationId, studentId },
      );
      const teamMembers = scopedRoster.filter(
        (m: { isTeamLead?: boolean; is_team_lead?: boolean }) => {
          const flagged =
            m?.isTeamLead === true ||
            (m as { is_team_lead?: boolean })?.is_team_lead === true;
          return !flagged;
        },
      );
      return {
        success: true,
        data: {
          project_id: id,
          opportunityId: id,
          status: 'none',
          report_access: {
            participation_mode: isTeam ? 'team' : 'individual',
            is_team_lead: viewerIsLead,
            can_edit_report_body: viewerIsLead,
            can_submit_report: viewerIsLead,
            team_member_count: Math.max(isTeam ? teamMembers.length + 1 : 1, 1),
            team_lead: isTeam
              ? {
                  name: leadProfile?.name || '',
                  email: leadProfile?.email || '',
                  student_id: canonicalLeadId || studentId,
                }
              : null,
          },
          section1: {
            participation_type: application.participationMode || 'individual',
            team_lead: {
              name: leadProfile?.name || '',
              fullName: leadProfile?.name || '',
              email: leadProfile?.email || '',
              mobile: leadProfile?.phone || '',
              cnic: leadProfile?.cnic || '',
              university: leadProfile?.university || '',
              program: leadProfile?.major || '',
              verified: true,
            },
            team_members: teamMembers,
            attendance_logs: [],
            metrics: {
              total_verified_hours: 0,
              total_active_days: 0,
              engagement_span: 0,
              attendance_frequency: 0,
              weekly_continuity: 0,
              eis_score: 0,
              engagement_category: 'Introductory Engagement',
              hec_compliance: 'below',
            },
          },
          // Explicit empty sections so clients never keep a deleted report's reflection/CII.
          section2: {},
          section3: {},
          section4: {},
          section5: {},
          section6: {},
          section7: {},
          section8: {},
          section9: {},
          section10: {},
          section11: {},
          cii_index: null,
          ciiV45: null,
          ciiV45Lock: null,
        },
      };
    }

    return {
      success: true,
      data: null,
    };
  }

  private async buildReportAccessForViewer(
    viewerStudentId: string,
    report: StudentReport,
  ) {
    const projectKey = (report.opportunityId || report.project_id || '').trim();
    const roster = this.looksLikeUuid(projectKey)
      ? await this.engagementService.getProjectTeamForReportDossier(projectKey)
      : [];

    const mine = this.looksLikeUuid(projectKey)
      ? await findPreferredProjectEnrollment(
          this.participantRepository,
          viewerStudentId,
          projectKey,
        )
      : null;

    if (!mine) {
      return {
        participation_mode: 'individual' as const,
        is_team_lead: true,
        can_edit_report_body: true,
        can_submit_report: true,
        team_member_count: 1,
        team_lead: null,
      };
    }

    // Mis-tagged individual seats that still share applicationId/team with a lead
    // must not get can_edit_report_body — they only update attendance.
    const looksTeam = enrollmentLooksLikeTeam(mine);
    const canonicalLeadId = await resolveCanonicalLeadStudentIdForViewer(
      this.participantRepository,
      projectKey,
      mine,
    );
    let isLead = false;
    if (looksTeam) {
      isLead = canonicalLeadId
        ? viewerStudentId === canonicalLeadId
        : mine.isTeamLead === true;
    } else if (canonicalLeadId) {
      isLead = viewerStudentId === canonicalLeadId;
    } else if (
      report.studentId &&
      report.studentId !== viewerStudentId &&
      (await this.participantMayAccessReport(viewerStudentId, report))
    ) {
      // Shared report owned by someone else on this project → viewer is a teammate.
      isLead = false;
    } else {
      isLead =
        mine.isTeamLead === true ||
        !report.studentId ||
        report.studentId === viewerStudentId;
    }

    const leadUser = canonicalLeadId
      ? await this.usersRepository.findOne({ where: { id: canonicalLeadId } })
      : report.student;

    const participationMode =
      looksTeam ||
      Boolean(canonicalLeadId) ||
      (!isLead && report.studentId !== viewerStudentId)
        ? ('team' as const)
        : ('individual' as const);

    return {
      participation_mode: participationMode,
      is_team_lead: isLead,
      can_edit_report_body: isLead,
      can_submit_report: isLead,
      team_member_count: Math.max(Array.isArray(roster) ? roster.length : 0, 1),
      team_lead:
        participationMode === 'team'
          ? {
              name: leadUser?.name || '',
              email: leadUser?.email || '',
              student_id: canonicalLeadId || report.studentId,
            }
          : null,
    };
  }

  /**
   * Legacy (pre-ciiV45) AI audit score, same rule as redactCiiV45ForExternalViewer: the student's own
   * report detail read (findOneByOpportunityOrId) must not see ai_generated_impact_score /
   * institutional_alignment_score before Admin has signed off — mirrors the gate
   * redactUnapprovedAiScoreForStudent already applies on the list endpoint's derived cii_score,
   * which this detail-read path was missing (section11 was passed through raw).
   */
  private static redactSection11ScoreForStudent<
    T extends {
      data?: {
        status?: string | null;
        faculty_status?: string | null;
        section11?: Record<string, unknown> | null;
      };
    },
  >(response: T): T {
    if (!response?.data?.section11) return response;
    if (
      isCommunityAwardLiveReport({
        status: response.data.status,
        faculty_status: response.data.faculty_status,
      })
    ) {
      return response;
    }
    const restSection11: Record<string, unknown> = {
      ...response.data.section11,
    };
    delete restSection11.ai_generated_impact_score;
    delete restSection11.institutional_alignment_score;
    delete restSection11.verified_narrative;
    return {
      ...response,
      data: { ...response.data, section11: restSection11 },
    };
  }

  /**
   * The CII v4.5 evaluation (per-criterion anchors, admin-facing rationale notes,
   * claim/evidence audit detail) must never reach the student or the partner organization
   * before Admin has approved and locked it — and even once locked, only the already-decided
   * outcome (final score, badge, section point totals, uplift/integrity totals, lock
   * hash/timestamp) is student/partner-facing, never the AI's internal reasoning. Faculty/admin
   * reads call formatReportResponse directly and keep the full record.
   *
   * Redact CII v4.5 for external viewers (students, partners, universities):
   *
   * Non-admin viewers can see the approved record with:
   * - Final score (AI or Admin-adjusted)
   * - Badge
   * - Section scores
   * - Uplift and integrity penalty totals
   * - Student feedback
   * - Audit trail (AI Score → Admin Approved Score if moderated)
   *
   * No one but Admin can edit the approved assessment.
   */
  private static redactCiiV45ForExternalViewer<
    T extends { data?: Record<string, unknown> },
  >(response: T): T {
    if (!response?.data) return response;
    const { ciiV45, ciiV45Lock } = redactCiiV45Fields(
      response.data.ciiV45 as Record<string, unknown> | null | undefined,
      response.data.ciiV45Lock as CiiV45LockInput,
    );

    return {
      ...response,
      data: {
        ...response.data,
        ciiV45,
        ciiV45Lock,
        // Independent AI analyses: only after CII is locked, and only the trend fields.
        independentAiAnalyses: redactIndependentAnalysesForExternal(
          response.data.independentAiAnalyses,
          response.data.ciiV45Lock as CiiV45LockInput,
        ),
      },
    };
  }

  private async formatReportResponse(
    report: StudentReport,
    attendanceParticipantStudentId?: string,
    options?: { allProjectAttendance?: boolean; teamAttendanceOnly?: boolean },
  ) {
    const pid = report.opportunityId || report.project_id;
    const attendeeId = attendanceParticipantStudentId ?? report.studentId;
    const projectKey = report.opportunityId || report.project_id;
    // Students see their own team's logs (location pins, evidence), never other teams' on the project.
    const teamParticipantIds =
      options?.allProjectAttendance && options.teamAttendanceOnly && pid
        ? await this.reportTeamParticipantIds(report, pid)
        : null;
    const [reportAccess, attendanceLogs, latestPayment, liveTeamFields] =
      await Promise.all([
        this.buildReportAccessForViewer(attendeeId, report),
        this.attendanceLogsRepository.find({
          where: teamParticipantIds?.length
            ? { projectId: pid, participantId: In(teamParticipantIds) }
            : options?.allProjectAttendance && !teamParticipantIds
              ? { projectId: pid }
              : {
                  participant: { studentId: attendeeId },
                  projectId: pid,
                },
          order: { dateOfEngagement: 'ASC', startTime: 'ASC' },
        }),
        this.findLatestManualPayment(report.studentId, projectKey),
        this.buildLiveSection1TeamFields(report),
      ]);
    const adminStatus = report.admin_status ?? 'pending';
    const { status, payment_verified, ...paymentRest } =
      this.paymentDerivedFields(
        latestPayment,
        report.status,
        adminStatus,
        report.faculty_status,
        report.opportunity,
      );
    const approvalContext = this.getPublicReportApprovalContext(report);
    const feedback = this.buildStudentReportFeedback(report);
    const isEditable = this.isReportEditableForStudent(report);
    const mappedAttendanceLogs = pid
      ? attendanceLogs.map((log) => ({
          id: log.id,
          participantId: log.participantId,
          date: log.dateOfEngagement,
          start_time: log.startTime,
          end_time: log.endTime,
          location: log.organizationName, // Mapping as location
          location_pin:
            (log as { locationPin?: string | null }).locationPin ?? null,
          activity_type: log.activityType,
          description: log.description,
          hours: hoursFromAttendanceLog(
            log as unknown as Record<string, unknown>,
          ),
          evidence_url: log.evidenceUrl,
          entryStatus: log.entryStatus,
          approval_status:
            (log as { approvalStatus?: string | null }).approvalStatus ?? null,
          approval_action_reason:
            (log as { approvalActionReason?: string | null })
              .approvalActionReason ?? null,
          assigned_approver_type:
            (log as { assignedApproverType?: string | null })
              .assignedApproverType ?? null,
          opportunity_creator_kind:
            (log as { opportunityCreatorKind?: string | null })
              .opportunityCreatorKind ?? null,
        }))
      : report.section1?.attendance_logs || [];
    // Only consumed by the `allProjectAttendance` metrics override below — skip the pass over
    // attendance logs entirely on the common path (a student viewing their own report).
    const liveLoggedHours = options?.allProjectAttendance
      ? (Array.isArray(mappedAttendanceLogs)
          ? mappedAttendanceLogs
          : []
        ).reduce((sum, log) => {
          const rec = log as { approval_status?: unknown; hours?: unknown };
          if (
            stringifyLoose(rec.approval_status || '').toLowerCase() ===
            'rejected'
          ) {
            return sum;
          }
          return sum + (Number(rec.hours) || 0);
        }, 0)
      : 0;
    const storedLeadRecord = this.asUnknownRecord(report.section1?.team_lead);
    const storedTeamLead =
      Object.keys(storedLeadRecord).length > 0
        ? {
            ...storedLeadRecord,
            fullName:
              this.pickTrimmedString(storedLeadRecord.fullName) ||
              this.pickTrimmedString(storedLeadRecord.name) ||
              '',
            cnic: this.engagementService.decryptCnicInternal(
              this.pickTrimmedString(storedLeadRecord.cnic),
            ),
          }
        : undefined;

    const opportunityLocation = report.opportunity
      ?.location as OpportunityLocationLike;
    const opportunityTimeline = report.opportunity
      ?.timeline as OpportunityTimelineLike;
    return {
      success: true,
      data: {
        id: report.id,
        report_id: report.id,
        ...this.reportVerificationPayload(report),
        is_editable: isEditable,
        report_access: reportAccess,
        feedback,
        admin_feedback: report.admin_feedback,
        student: {
          id: report.student?.id,
          name: report.student?.name,
          email: report.student?.email,
        },
        opportunity: {
          id: report.opportunity?.id,
          title: report.opportunity?.title,
          city: opportunityLocation?.city,
          start_date: opportunityTimeline?.start_date,
          end_date: opportunityTimeline?.end_date,
          expected_hours: opportunityTimeline?.expected_hours,
          participation_scope:
            (report.opportunity?.participation_scope as unknown) ?? null,
          restricted_universities:
            report.opportunity?.restricted_universities ?? null,
        },
        required_hours: requiredHoursPerStudentFromOpportunity(
          report.opportunity,
        ),
        project_id: report.project_id,
        projectId: projectKey,
        opportunityId: report.opportunityId,
        status,
        payment_verified,
        ...paymentRest,
        partner_status: report.partner_status,
        ...approvalContext,
        faculty_status: report.faculty_status,
        faculty_remarks: report.faculty_remarks,
        private_candidate: isPrivateCandidateOpportunity(report.opportunity),
        review_route: reviewRouteForOpportunity(report.opportunity),
        admin_status: adminStatus,
        admin_approval_status: adminStatus,
        submission_date: report.submission_date,
        submitted_at:
          report.reportSubmittedAt ??
          report.submission_date ??
          report.createdAt,
        report_submitted_at: report.reportSubmittedAt,
        partner_approved_at: report.partnerApprovedAt,
        admin_approved_at: report.adminApprovedAt,
        closed_at: report.closedAt,
        close_reason: report.closeReason,
        evidence_urls: this.collectEvidenceUrls(report),
        section1: this.sanitizeSection1ForClient(report.section1, {
          participation_type:
            liveTeamFields.participation_type ||
            report.section1?.participation_type,
          team_lead: liveTeamFields.team_lead ?? storedTeamLead,
          team_members:
            Array.isArray(liveTeamFields.team_members) &&
            liveTeamFields.team_members.length > 0
              ? liveTeamFields.team_members
              : Array.isArray(report.section1?.team_members)
                ? report.section1.team_members
                : [],
          attendance_logs: mappedAttendanceLogs,
          // Gate on whether any live logs exist at all, not on the resulting total being > 0 —
          // a project where every logged session was rejected has a genuine live total of 0 and
          // must still override the (now-stale) stored metrics rather than silently falling back
          // to them, the same falsy-zero distinction `mapFacultyListPackage` makes.
          metrics:
            options?.allProjectAttendance &&
            Array.isArray(mappedAttendanceLogs) &&
            mappedAttendanceLogs.length > 0
              ? {
                  ...this.asUnknownRecord(report.section1?.metrics),
                  total_verified_hours: liveLoggedHours,
                }
              : report.section1?.metrics,
        }),
        section2: report.section2,
        section3: report.section3,
        section4: report.section4,
        section5: report.section5,
        section6: report.section6,
        section7: report.section7,
        section8: report.section8,
        section9: report.section9,
        section10: report.section10,
        section11: report.section11,
        ciiV45: report.ciiV45,
        ciiV45Lock: report.ciiV45Lock,
        cii_score: resolveDisplayCii(report),
        independentAiAnalyses: report.independentAiAnalyses,
        review_package:
          report.review_package ||
          (report.status &&
          report.status !== 'draft' &&
          report.status !== 'continue'
            ? buildReportReviewPackage(
                report,
                this.configService.get<string>('FRONTEND_URL') ||
                  this.configService.get<string>('APP_URL') ||
                  '',
              )
            : null),
        created_at: report.createdAt,
        updated_at: report.updatedAt,
        last_saved: report.updatedAt,
        last_edited_at: report.updatedAt,
        last_edited_by:
          reportAccess.team_lead?.name || report.student?.name || null,
      },
    };
  }

  /**
   * Admin delete. Only the flags that are true are removed.
   * A request with no flags still deletes only the report, matching the first version of this route.
   * Opportunity and enrollment seats are never removed here.
   */
  async removeReport(
    id: string,
    options?: {
      delete_report?: boolean;
      delete_attendance?: boolean;
      delete_payment?: boolean;
    },
  ) {
    const report = await this.studentReportsRepository.findOne({
      where: { id },
    });
    if (!report) {
      throw new NotFoundException('Report not found');
    }

    const explicit = Boolean(
      options &&
      (options.delete_report !== undefined ||
        options.delete_attendance !== undefined ||
        options.delete_payment !== undefined),
    );
    const deleteReport = explicit ? Boolean(options?.delete_report) : true;
    const deleteAttendance = Boolean(options?.delete_attendance);
    const deletePayment = Boolean(options?.delete_payment);
    if (!deleteReport && !deleteAttendance && !deletePayment) {
      throw new BadRequestException('Choose at least one item to delete.');
    }

    const projectId = this.reportProjectKey(report);
    const roster = projectId
      ? await this.participantRepository.find({ where: { projectId } })
      : [];
    const owner =
      roster.find((row) => row.studentId === report.studentId) ||
      roster.find(
        (row) => row.isTeamLead && row.studentId === report.studentId,
      ) ||
      null;
    const teamId = (owner?.teamId || '').trim();
    const applicationId = (owner?.applicationId || '').trim();
    let team = roster.filter((row) => row.studentId === report.studentId);
    if (teamId) {
      team = roster.filter((row) => (row.teamId || '').trim() === teamId);
    } else if (applicationId) {
      team = roster.filter(
        (row) => (row.applicationId || '').trim() === applicationId,
      );
    } else if (team.length === 0 && report.studentId) {
      team = roster.filter((row) => row.studentId === report.studentId);
    }
    const participantIds = [
      ...new Set(team.map((row) => row.id).filter(Boolean)),
    ];
    const studentIds = [
      ...new Set(
        team
          .map((row) => (row.studentId || '').trim())
          .filter(Boolean)
          .concat(report.studentId ? [report.studentId] : []),
      ),
    ];

    try {
      const result = await this.studentReportsRepository.manager.transaction(
        async (em) => {
          const attendanceRepo = em.getRepository(AttendanceLog);
          const paymentRepo = em.getRepository(Payment);
          const reportRepo = em.getRepository(StudentReport);
          const participationRepo = em.getRepository(Participation);
          let attendanceRemoved = 0;
          let paymentsRemoved = 0;

          if (deleteAttendance && projectId) {
            let ids = participantIds;
            if (!ids.length && studentIds.length) {
              const parts = await participationRepo.find({
                where: { projectId, studentId: In(studentIds) },
              });
              ids = parts.map((row) => row.id).filter(Boolean);
            }
            if (ids.length) {
              const removed = await attendanceRepo.delete({
                projectId,
                participantId: In(ids),
              });
              attendanceRemoved = removed.affected ?? 0;
            }
          }

          if (deletePayment && projectId && studentIds.length > 0) {
            const removed = await paymentRepo.delete({
              projectId,
              studentId: In(studentIds),
            });
            paymentsRemoved = removed.affected ?? 0;
          }

          if (!deleteReport && deleteAttendance) {
            const clearSection1Attendance = (
              section1: StudentReport['section1'] | null | undefined,
            ) => ({
              ...(section1 ?? {}),
              attendance_logs: [],
              metrics: {
                total_verified_hours: 0,
                total_active_days: 0,
                engagement_span: section1?.metrics?.engagement_span ?? 0,
                attendance_frequency: 0,
                weekly_continuity: 0,
                eis_score: 0,
                engagement_category:
                  section1?.metrics?.engagement_category ?? '',
                hec_compliance: section1?.metrics?.hec_compliance ?? '',
              },
            });

            await reportRepo.update(report.id, {
              section1: clearSection1Attendance(
                report.section1,
              ) as StudentReport['section1'],
            });

            // Same project + team students may have leftover draft rows with cached logs.
            if (studentIds.length) {
              const siblings = await reportRepo.find({
                where: [
                  { opportunityId: projectId, studentId: In(studentIds) },
                  { project_id: projectId, studentId: In(studentIds) },
                ],
              });
              for (const sibling of siblings) {
                if (sibling.id === report.id) continue;
                await reportRepo.update(sibling.id, {
                  section1: clearSection1Attendance(
                    sibling.section1,
                  ) as StudentReport['section1'],
                });
              }
            }
          }

          let reportsRemoved = 0;
          let reportIdsRemoved: string[] = [];
          if (deleteReport) {
            // Remove this report and any leftover same-project team drafts so
            // reflection / CII / section bodies cannot reappear after delete.
            const idsToDelete = new Set<string>([report.id]);
            if (projectId && studentIds.length) {
              const siblings = await reportRepo.find({
                where: [
                  { opportunityId: projectId, studentId: In(studentIds) },
                  { project_id: projectId, studentId: In(studentIds) },
                ],
              });
              for (const sibling of siblings) {
                if (sibling?.id) idsToDelete.add(sibling.id);
              }
            }
            reportIdsRemoved = [...idsToDelete];
            await reportRepo.delete({ id: In(reportIdsRemoved) });
            reportsRemoved = reportIdsRemoved.length;
          }

          return {
            attendanceRemoved,
            paymentsRemoved,
            reportsRemoved,
            reportIdsRemoved,
          };
        },
      );

      const parts: string[] = [];
      if (deleteReport) {
        parts.push(
          result.reportsRemoved > 1
            ? `${result.reportsRemoved} report rows`
            : 'the report',
        );
      }
      if (deleteAttendance) {
        parts.push(
          `${result.attendanceRemoved} attendance session${result.attendanceRemoved === 1 ? '' : 's'}`,
        );
      }
      if (deletePayment) {
        parts.push(
          `${result.paymentsRemoved} payment slip${result.paymentsRemoved === 1 ? '' : 's'}`,
        );
      }

      return {
        success: true,
        message: `Deleted ${parts.join(', ')}.`,
        deleted: {
          report: deleteReport,
          report_ids: result.reportIdsRemoved,
          attendance: deleteAttendance ? result.attendanceRemoved : 0,
          payment: deletePayment ? result.paymentsRemoved : 0,
        },
      };
    } catch (error) {
      if (error instanceof QueryFailedError) {
        throw new BadRequestException(
          'This could not be deleted because another record still depends on it.',
        );
      }
      throw error;
    }
  }

  async verifyReport(
    id: string,
    action: 'approve' | 'reject' | 'unlock' | 'close',
    role: string = 'admin',
    reason?: string,
    organizationId?: string,
    force?: boolean,
    actor?: { id: string; name?: string },
  ) {
    if (!['approve', 'reject', 'unlock', 'close'].includes(action)) {
      throw new BadRequestException(
        'action must be approve, reject, unlock, or close',
      );
    }

    const report = await this.studentReportsRepository.findOne({
      where: { id },
      relations: ['opportunity'],
    });

    if (!report) {
      throw new NotFoundException('Report not found');
    }

    // Snapshot for the atomic compare-and-swap write below — see the guarded update at the end
    // of this method for why a blind full-entity save() here would race a concurrent reviewer.
    const originalAdminStatus = report.admin_status;
    const originalPartnerStatus = report.partner_status;

    const privateCandidate = isPrivateCandidateOpportunity(report.opportunity);

    const isPartnerReviewer = this.isPartnerReviewerRole(role);
    if (isPartnerReviewer) {
      throw new ForbiddenException(
        'Report approval is handled by CIEL PK Admin only. Partners can open the published package read-only.',
      );
    }

    const decisionStamp = new Date();
    const currentStatusKey = String(report.status || '').toLowerCase();
    if (
      action === 'approve' &&
      ['draft', 'continue', ''].includes(currentStatusKey)
    ) {
      throw new BadRequestException(
        'This report has not been submitted yet and cannot be approved.',
      );
    }
    // A closed report was deliberately pulled from published results; a stray click on Approve must
    // not silently republish it (and leave it "verified" with a close stamp still on it). Reopen it
    // first (unlock / send back), let the student resubmit, then approve.
    if (action === 'approve' && currentStatusKey === 'closed') {
      throw new BadRequestException(
        'This report was closed. Reopen it (unlock or send back for changes) and wait for the student to resubmit before approving it again.',
      );
    }
    // A report that was sent back stays unpublishable until the student resubmits it — otherwise a
    // second click on Approve would publish the very content that was just rejected.
    if (
      action === 'approve' &&
      ['revision', 'rejected'].includes(currentStatusKey)
    ) {
      throw new BadRequestException(
        'This report was sent back for revision. It can be accepted only after the student resubmits it.',
      );
    }
    if (
      !isPartnerReviewer &&
      role === 'admin' &&
      (action === 'reject' || action === 'unlock') &&
      !force
    ) {
      const hasAward =
        Array.isArray(report.awardBadges) && report.awardBadges.length > 0;
      if (
        currentStatusKey === 'verified' ||
        currentStatusKey === 'paid' ||
        hasAward
      ) {
        throw new BadRequestException(
          `This report is already ${hasAward && currentStatusKey !== 'verified' && currentStatusKey !== 'paid' ? 'awarded' : currentStatusKey}. Re-sending it for changes will undo a published decision; pass force=true to confirm.`,
        );
      }
    }
    if (action === 'close') {
      if (isPartnerReviewer) {
        throw new ForbiddenException('Only admins can close reports');
      }
      if (!reason?.trim()) {
        throw new BadRequestException(
          'A reason is required to close a report.',
        );
      }
      if (
        currentStatusKey !== 'verified' &&
        currentStatusKey !== 'paid' &&
        report.admin_status !== 'approved'
      ) {
        throw new BadRequestException(
          'Only an already-approved/published report can be closed. Use reject or unlock for a report still in review.',
        );
      }
      // Deliberately does not touch ciiV45/ciiV45Lock/awardBadges — unlike reject/unlock, close does
      // not anticipate the student fixing and resubmitting content, so the locked analysis stays
      // as the historical record of what was published. isVerifiedReport/isSubmittedAndLiveReport
      // (report-status.util.ts) already exclude status 'closed' from every count/leaderboard.
      report.status = 'closed';
      report.closedAt = decisionStamp;
      report.closedByAdminId = actor?.id ?? null;
      report.closeReason = reason.trim();
    } else if (action === 'unlock') {
      if (isPartnerReviewer) {
        throw new ForbiddenException('Only admins can unlock reports');
      }
      report.status = 'draft';
      report.admin_status = 'pending';
      report.partner_status = 'pending';
      report.partnerApprovedAt = null;
      report.adminApprovedAt = null;
      // Back to a real draft: without clearing the submit stamp the student's autosaves are
      // silently discarded (the "keep lifecycle" shortcut treats the report as still submitted).
      report.reportSubmittedAt = null;
      this.supersedeCiiLock(report, 'unlocked');
      report.awardBadges = [];
      if (reason) {
        report.admin_feedback = reason;
      }
    } else if (action === 'reject') {
      if (!reason?.trim()) {
        throw new BadRequestException(
          'feedback or reason is required when rejecting',
        );
      }
      report.status = 'revision';
      if (role === 'admin') report.admin_status = 'rejected';
      if (isPartnerReviewer) {
        report.partner_status = 'rejected';
        report.partnerApprovedAt = null;
        // The report goes back to the student for edits, so CIEL PK's earlier acceptance no longer
        // covers the content: faculty/university evidence access and the publish package must be
        // re-earned when the admin accepts the resubmission.
        if (report.admin_status === 'approved') report.admin_status = 'pending';
      }
      report.adminApprovedAt = null;
      report.admin_feedback = reason.trim();
      // The score was computed on content that is about to change; it must be re-run and re-locked.
      if (role === 'admin') {
        this.supersedeCiiLock(report, 'rejected');
        report.awardBadges = [];
      }
    } else if (action === 'approve') {
      await this.assertReportFeeClearedBeforeApproval(report);
      if (isPartnerReviewer) {
        report.partner_status = 'approved';
        report.partnerApprovedAt = decisionStamp;
        report.status =
          report.admin_status === 'approved' ? 'verified' : 'partner_verified';
      } else if (role === 'admin') {
        if (privateCandidate) {
          if (action === 'approve' && !isCiiFacultyLocked(report.ciiV45Lock)) {
            throw new BadRequestException(
              'Run and confirm the CII analysis before publishing this private-candidate report.',
            );
          }
          if (
            report.faculty_status !== 'approved' &&
            report.faculty_status !== 'not_applicable' &&
            report.faculty_status !== 'not_required'
          ) {
            report.faculty_status = 'not_applicable';
          }
        } else {
          // Faculty login is read-only going forward. Allow publish when:
          // - CII is locked by CIEL PK Admin (new path), or
          // - faculty_status is already approved (legacy in-flight reports).
          const ciiLocked = isCiiFacultyLocked(report.ciiV45Lock);
          const facultyAlreadyApproved = report.faculty_status === 'approved';
          if (!ciiLocked && !facultyAlreadyApproved) {
            throw new BadRequestException(
              'Run and confirm the CII analysis before publishing this report.',
            );
          }
          if (ciiLocked && !facultyAlreadyApproved) {
            report.faculty_status = 'approved';
          }
        }
        // NOTE: admin_status records CIEL PK's own decision. Report approval no longer
        // waits on partner_status — CIEL PK Admin is the sole report approver.
        report.admin_status = 'approved';
        // Re-approving must not move the publish timestamp.
        report.adminApprovedAt =
          originalAdminStatus === 'approved' && report.adminApprovedAt
            ? report.adminApprovedAt
            : decisionStamp;
        report.status = 'verified';
        if (!isReportPartnerStepSatisfied(report.partner_status)) {
          report.partner_status = 'not_applicable';
        }
      }
    }

    // The package saved at submit time predates the analysis lock and any later evidence edits;
    // rebuild it when CIEL PK publishes so every API payload agrees with the publish email.
    let refreshedReviewPackage: StudentReport['review_package'] | undefined;
    if (action === 'approve' && !isPartnerReviewer && role === 'admin') {
      try {
        refreshedReviewPackage = buildReportReviewPackage(
          report,
          this.configService.get<string>('FRONTEND_URL') ||
            this.configService.get<string>('APP_URL') ||
            '',
        ) as unknown as StudentReport['review_package'];
        report.review_package = refreshedReviewPackage;
      } catch (error) {
        this.logger.warn(
          `Could not refresh review package for report ${report.id}: ${(error as Error)?.message}`,
        );
      }
    }

    // Atomic compare-and-swap: the WHERE guard re-checks that admin_status/partner_status haven't
    // changed since we read them above, so two concurrent reviewers (double-click, two tabs, or a
    // partner-reject racing an admin-approve) can't silently clobber each other via a blind
    // full-entity save() — same bug class already fixed elsewhere this session (FYP's
    // supervisorReviewFyp, approveCiiV45ForAdmin/runCiiV45AnalysisForAdmin).
    const verifyUpdateResult = await this.studentReportsRepository
      .createQueryBuilder()
      .update(StudentReport)
      .set({
        status: report.status,
        admin_status: report.admin_status,
        partner_status: report.partner_status,
        faculty_status: report.faculty_status,
        partnerApprovedAt: report.partnerApprovedAt,
        adminApprovedAt: report.adminApprovedAt,
        admin_feedback: report.admin_feedback,
        ...(action === 'close'
          ? {
              closedAt: report.closedAt,
              closedByAdminId: report.closedByAdminId,
              closeReason: report.closeReason,
            }
          : {}),
        ...((refreshedReviewPackage
          ? { review_package: refreshedReviewPackage }
          : {}) as Record<string, never>),
        ...((action === 'unlock' || (action === 'reject' && role === 'admin')
          ? {
              ciiV45: report.ciiV45,
              ciiV45Lock: report.ciiV45Lock,
              awardBadges: report.awardBadges,
              ...(action === 'unlock'
                ? { reportSubmittedAt: report.reportSubmittedAt }
                : {}),
            }
          : {}) as Record<string, never>),
        ...(!isPartnerReviewer && role === 'admin' && actor?.id
          ? {
              adminReviewedBy: actor.name
                ? `${actor.name} (${actor.id})`.slice(0, 255)
                : actor.id,
              adminReviewedAt: decisionStamp,
            }
          : {}),
      })
      .where('id = :id', { id: report.id })
      .andWhere('admin_status = :originalAdminStatus', { originalAdminStatus })
      .andWhere('partner_status = :originalPartnerStatus', {
        originalPartnerStatus,
      })
      .execute();
    if (!verifyUpdateResult.affected) {
      throw new BadRequestException(
        'This report was just updated by another reviewer — please refresh and try again.',
      );
    }

    // Package mail fires once, on the transition into Super Admin approval — not on repeat approves
    // (and not again when the partner completes later: stakeholders already have the package).
    if (
      action === 'approve' &&
      !isPartnerReviewer &&
      role === 'admin' &&
      report.admin_status === 'approved' &&
      originalAdminStatus !== 'approved'
    ) {
      void this.notifyReviewPackagePublished(report).catch((err) =>
        this.logger.error(
          `Publish package notification failed for report ${report.id}: ${(err as Error)?.message}`,
        ),
      );
    }
    // Tell the student when CIEL PK sends the report back, reopens it, or closes it.
    if (
      !isPartnerReviewer &&
      role === 'admin' &&
      (action === 'reject' || action === 'unlock' || action === 'close')
    ) {
      void this.notifyStudentAdminDecision(
        report,
        action === 'reject'
          ? 'revision'
          : action === 'close'
            ? 'closed'
            : 'unlocked',
        reason,
      ).catch((err) =>
        this.logger.error(
          `Student decision notification failed for report ${report.id}: ${(err as Error)?.message}`,
        ),
      );
    }
    // Section 9.5 follow-up: publish activates the partner check the student planned (idempotent,
    // no-op when the student chose "No"); sending the report back / reopening / closing cancels
    // any email still scheduled. Never blocks or fails the review decision itself.
    if (!isPartnerReviewer && role === 'admin' && this.followUpsService) {
      const followUps = this.followUpsService;
      const task =
        action === 'approve' && report.admin_status === 'approved'
          ? followUps.activateForReport(report.id, actor)
          : action === 'reject' || action === 'unlock' || action === 'close'
            ? followUps.cancelForReport(report.id, `report_${action}`, actor)
            : null;
      if (task) {
        void task.catch((err) =>
          this.logger.error(
            `Follow-up ${action} hook failed for report ${report.id}: ${(err as Error)?.message}`,
          ),
        );
      }
    }

    const actionMessage =
      action === 'approve'
        ? 'approved'
        : action === 'reject'
          ? 'rejected'
          : action === 'close'
            ? 'closed'
            : 'unlocked';

    return {
      success: true,
      message: `Report ${actionMessage} successfully.`,
      data: {
        id: report.id,
        status: report.status,
        partner_status: report.partner_status,
        admin_status: report.admin_status,
        faculty_status: report.faculty_status,
        report_submitted_at: report.reportSubmittedAt,
        partner_approved_at: report.partnerApprovedAt,
        admin_approved_at: report.adminApprovedAt,
        closed_at: report.closedAt,
        close_reason: report.closeReason,
      },
    };
  }

  /** Retires the CII lock (kept in `ciiV45.previousLocks` for audit) so the score must be re-run. */
  private supersedeCiiLock(
    report: StudentReport,
    reason: 'rejected' | 'unlocked',
  ) {
    // The earlier CII approval (faculty_status mirrors the lock) belonged to the content that is
    // being sent back; without this reset the admin could re-publish the resubmitted report with
    // no fresh analysis.
    if (
      ['approved', 'verified'].includes(
        String(report.faculty_status || '').toLowerCase(),
      )
    ) {
      report.faculty_status = 'pending';
    }
    const lock = report.ciiV45Lock as unknown as Record<string, unknown> | null;
    if (!lock || (lock.locked !== true && lock.locked !== 'true')) return;
    const prev = (report.ciiV45 ?? {}) as unknown as Record<string, unknown>;
    const history: unknown[] = Array.isArray(prev.previousLocks)
      ? prev.previousLocks
      : [];
    report.ciiV45 = {
      ...prev,
      previousLocks: [
        ...history,
        {
          ...lock,
          supersededAt: new Date().toISOString(),
          supersededBy: reason,
        },
      ],
    } as unknown as StudentReport['ciiV45'];
    report.ciiV45Lock = null;
  }

  private async notifyStudentAdminDecision(
    report: StudentReport,
    kind: 'revision' | 'unlocked' | 'closed',
    note?: string,
  ): Promise<void> {
    const student =
      report.student ??
      (await this.usersRepository.findOne({ where: { id: report.studentId } }));
    const title =
      report.opportunity?.title ||
      report.project_id ||
      'your community service report';
    const heading =
      kind === 'revision'
        ? 'Report needs changes'
        : kind === 'closed'
          ? 'Report closed'
          : 'Report reopened';
    const body =
      kind === 'revision'
        ? `CIEL PK sent "${title}" back for changes. Open it, fix the notes and submit again.`
        : kind === 'closed'
          ? `CIEL PK closed "${title}" and removed it from published results.`
          : `CIEL PK reopened "${title}" so you can update it. Submit it again when ready.`;
    if (this.notificationsService && report.studentId) {
      await this.notificationsService.createNotification(report.studentId, {
        type: 'approval',
        title: heading,
        message: note?.trim() ? `${body} ${note.trim()}` : body,
      });
    }
    if (student?.email) {
      await this.mailService.sendStudentReportAdminDecision(
        student.email,
        (student.name || '').split(' ')[0] || 'there',
        title,
        kind,
        note,
      );
    }
  }

  async checkReportStatus(studentId: string, opportunityId?: string) {
    if (!opportunityId) {
      const mergedReports =
        await this.loadMergedReportEntitiesForStudent(studentId);

      const data: Record<string, unknown>[] = [];
      for (const r of mergedReports) {
        const projectKey = r.opportunityId || r.project_id;
        const latest = await this.findLatestManualPayment(
          r.studentId,
          projectKey,
        );
        const adminStatus = r.admin_status ?? 'pending';
        const { status, payment_verified, ...paymentRest } =
          this.paymentDerivedFields(
            latest,
            r.status,
            adminStatus,
            r.faculty_status,
            r.opportunity,
          );
        const feedback = this.buildStudentReportFeedback(r);
        data.push({
          status,
          payment_verified,
          ...paymentRest,
          report_id: r.id,
          ...this.reportVerificationPayload(r),
          project_id: r.project_id,
          projectId: projectKey,
          opportunity_id: r.opportunityId,
          opportunity_title: r.opportunity?.title,
          admin_status: adminStatus,
          admin_approval_status: adminStatus,
          partner_status: r.partner_status,
          faculty_status: r.faculty_status,
          private_candidate: isPrivateCandidateOpportunity(r.opportunity),
          review_route: reviewRouteForOpportunity(r.opportunity),
          feedback,
          admin_feedback: r.admin_feedback,
          is_editable: this.isReportEditableForStudent(r),
          submission_date: r.submission_date,
          report_submitted_at: r.reportSubmittedAt,
          partner_approved_at: r.partnerApprovedAt,
          admin_approved_at: r.adminApprovedAt,
        });
      }

      return {
        success: true,
        data,
      };
    }

    const resolved = await this.resolveReportRecordForParticipantRead(
      studentId,
      opportunityId,
    );
    const report = resolved.report;

    if (!report) {
      return {
        success: true,
        data: {
          status: 'none',
          report_id: null,
          feedback: null,
        },
      };
    }

    const latest = await this.findLatestManualPayment(
      report.studentId,
      report.opportunityId || report.project_id,
    );
    const adminStatus = report.admin_status ?? 'pending';
    const { status, payment_verified, ...paymentRest } =
      this.paymentDerivedFields(
        latest,
        report.status,
        adminStatus,
        report.faculty_status,
        report.opportunity,
      );
    const feedback = this.buildStudentReportFeedback(report);

    return {
      success: true,
      data: {
        status,
        payment_verified,
        ...paymentRest,
        report_id: report.id,
        ...this.reportVerificationPayload(report),
        project_id: report.project_id,
        projectId: report.opportunityId || report.project_id,
        opportunity_id: report.opportunityId,
        admin_status: adminStatus,
        admin_approval_status: adminStatus,
        partner_status: report.partner_status,
        faculty_status: report.faculty_status,
        private_candidate: isPrivateCandidateOpportunity(report.opportunity),
        review_route: reviewRouteForOpportunity(report.opportunity),
        feedback,
        admin_feedback: report.admin_feedback,
        is_editable: this.isReportEditableForStudent(report),
        submission_date: report.submission_date,
        report_submitted_at: report.reportSubmittedAt,
        partner_approved_at: report.partnerApprovedAt,
        admin_approved_at: report.adminApprovedAt,
      },
    };
  }

  private generateSDGStage1Summary(report: StudentReport): string {
    const goal =
      report.primary_sdg_goal || report.section3?.primary_sdg?.goal_number || 4;
    const goalTitle =
      report.section3?.primary_sdg?.goal_title || 'Quality Education';
    const target =
      report.primary_sdg_target ||
      report.section3?.primary_sdg?.target_code ||
      report.section3?.primary_sdg?.target_id ||
      '4.4';
    const indicator =
      report.primary_sdg_indicator ||
      report.section3?.primary_sdg?.indicator_code ||
      report.section3?.primary_sdg?.indicator_id ||
      '4.4.1';

    return `This project is aligned with SDG ${goal} (${goalTitle}), Target ${target}. The planned intervention focuses on contributing toward indicator ${indicator}. Full validation of indicator-level contribution logic will be determined after measurable outputs and outcomes are submitted in Sections 4 and 5.`;
  }

  private classifyProblem(text: string): string {
    const t = (text || '').toLowerCase();
    if (
      t.includes('school') ||
      t.includes('student') ||
      t.includes('learning') ||
      t.includes('education')
    )
      return 'Education Access Gap';
    if (
      t.includes('skills') ||
      t.includes('training') ||
      t.includes('capacity') ||
      t.includes('competency')
    )
      return 'Skills Deficiency';
    if (
      t.includes('internet') ||
      t.includes('digital') ||
      t.includes('technology') ||
      t.includes('access')
    )
      return 'Digital Divide';
    if (
      t.includes('health') ||
      t.includes('sanitation') ||
      t.includes('hygiene')
    )
      return 'Health Awareness Gap';
    if (t.includes('waste') || t.includes('climate') || t.includes('pollution'))
      return 'Environmental Degradation';
    if (t.includes('policy') || t.includes('governance') || t.includes('law'))
      return 'Policy / Governance Gap';
    if (
      t.includes('infrastructure') ||
      t.includes('building') ||
      t.includes('road')
    )
      return 'Infrastructure Deficiency';
    if (t.includes('gender') || t.includes('equality'))
      return 'Gender Inequality';
    if (
      t.includes('economic') ||
      t.includes('opportunity') ||
      t.includes('jobs') ||
      t.includes('poverty')
    )
      return 'Economic Opportunity Gap';
    if (
      t.includes('data') ||
      t.includes('system') ||
      t.includes('inefficiency')
    )
      return 'Data / System Inefficiency';
    return 'Other';
  }

  private detectBeneficiary(text: string): string {
    const t = (text || '').toLowerCase();
    if (t.includes('students')) return 'Students';
    if (t.includes('women')) return 'Women';
    if (t.includes('youth')) return 'Youth';
    if (t.includes('business') || t.includes('smes')) return 'Small Businesses';
    if (t.includes('rural')) return 'Rural Communities';
    if (
      t.includes('low-income') ||
      t.includes('household') ||
      t.includes('poor')
    )
      return 'Low-Income Households';
    if (t.includes('public') || t.includes('institution'))
      return 'Public Institutions';
    return 'Community Members';
  }

  private generateSection2Summary(
    report: StudentReport,
    opportunity?: Opportunity,
  ): string {
    const pCategory = this.classifyProblem(report.section2?.problem_statement);
    const beneficiary = this.detectBeneficiary(
      report.section2?.problem_statement,
    );

    const oppLocation = opportunity?.location as OpportunityLocationLike;
    const oppTimeline = opportunity?.timeline as OpportunityTimelineLike;
    let district = oppLocation?.district || 'District';
    let province = oppLocation?.province || 'Province';
    let country = oppLocation?.country || 'Pakistan';

    // Fallback to timeline if necessary
    if (!oppLocation?.district && oppTimeline?.location_district) {
      district = oppTimeline.location_district;
      province = oppTimeline.location_province || province;
      country = oppTimeline.location_country || country;
    }

    const location = `${district}, ${province}, ${country}`;

    const evidence = this.formatBaselineEvidenceSource(report.section2);

    const discipline = report.section2?.discipline || 'Academic Alignment';

    return `This project addresses a documented gap in ${pCategory} affecting ${beneficiary} in ${location}. Baseline assessment was informed through ${evidence}. The project demonstrates academic alignment with ${discipline}, ensuring structured and evidence-based engagement.`;
  }

  private parseFormData(formData: unknown): ParsedReportFormData {
    const result: Record<string, unknown> = {};
    const source = formData as Record<string, unknown>;

    for (const key in source) {
      const value = source[key];
      this.setNestedProperty(result, key, value);
    }

    return result as ParsedReportFormData;
  }

  private setNestedProperty(
    obj: Record<string, unknown>,
    path: string,
    value: unknown,
  ) {
    setNestedPropertyUtil(obj, path, value);
  }

  private async saveFiles(
    files: Express.Multer.File[],
    reportId: string,
  ): Promise<{ [key: string]: string[] }> {
    const filePaths: { [key: string]: string[] } = {};

    for (const file of files) {
      const fieldName = file.fieldname;
      const section = this.getSectionFromFieldName(fieldName);
      const folder = `student-reports/${reportId}/${section}`;

      const s3Url = await this.s3Service.uploadFile(file, folder);

      if (!filePaths[section]) {
        filePaths[section] = [];
      }
      filePaths[section].push(s3Url);
    }

    return filePaths;
  }

  private getSectionFromFieldName(fieldName: string): string {
    const sectionMatch = fieldName.match(/section(\d+)/);
    return sectionMatch ? `section${sectionMatch[1]}` : 'general';
  }

  private updateReportWithFilePaths(
    report: StudentReport,
    filePaths: { [key: string]: string[] },
  ) {
    const sections = report as unknown as Record<
      string,
      { media_urls?: string[] } | null | undefined
    >;
    for (const section in filePaths) {
      const target = sections[section];
      if (target) {
        // Initialize media_urls if it doesn't exist
        if (!target.media_urls) {
          target.media_urls = [];
        }
        // Add new URLs to the section
        target.media_urls.push(...filePaths[section]);
      }
    }
  }

  private async handleFacultyAssignment(
    report: StudentReport,
    email: string,
    sendInvite = true,
  ) {
    // 1. Search for faculty user
    const facultyUser = await this.usersRepository.findOne({
      where: { email: email.toLowerCase(), role: UserRole.FACULTY },
    });

    if (facultyUser) {
      // Already exists, link it
      report.facultyId = facultyUser.id;
      // No need to invite if they already have an account, but maybe notify?
      // For now, just link.
    } else {
      // Does not exist, clear any previous link and trigger invite
      report.facultyId = null;
      if (!sendInvite) return;

      // Get student name and project title for the email
      const student = await this.usersRepository.findOne({
        where: { id: report.studentId },
      });
      const opportunity = await this.opportunitiesRepository.findOne({
        where: { id: report.opportunityId },
      });
      const projectTitle =
        opportunity?.title || report.project_id || 'Student Project';
      // No account yet, so greet the faculty by the supervisor name on the opportunity
      // when the invite goes to that same supervisor.
      const supervision = (opportunity?.supervision ?? {}) as {
        contact?: unknown;
        supervisor_name?: unknown;
      };
      const supervisorName =
        typeof supervision.contact === 'string' &&
        supervision.contact.trim().toLowerCase() ===
          email.trim().toLowerCase() &&
        typeof supervision.supervisor_name === 'string'
          ? supervision.supervisor_name
          : null;

      void this.mailService
        .sendFacultyInvite(
          email,
          student?.name || 'A Student',
          projectTitle,
          supervisorName,
        )
        .catch((error) => {
          this.logger.warn(
            `Faculty invite email failed for report ${report.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
  }

  private resolveCiiScoreFromPayload(
    section11?: Record<string, unknown> | null,
    ciiIndex?: Record<string, unknown> | null,
  ): number | null {
    const readScore = (value: unknown): number | null => {
      if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.min(100, Math.max(0, Math.round(value)));
      }
      if (typeof value === 'string') {
        const match = value.trim().match(/\d+(?:\.\d+)?/);
        if (!match) return null;
        const parsed = Number(match[0]);
        return Number.isFinite(parsed)
          ? Math.min(100, Math.max(0, Math.round(parsed)))
          : null;
      }
      return null;
    };

    const cii = (ciiIndex ?? section11?.cii_index) as
      | Record<string, unknown>
      | undefined;
    const fromCii =
      readScore(cii?.totalScore) ??
      readScore(cii?.total_score) ??
      readScore(cii?.score) ??
      readScore(section11?.ai_generated_impact_score);

    if (fromCii !== null) return fromCii;

    const summary =
      typeof section11?.summary_text === 'string' ? section11.summary_text : '';
    const patterns = [
      /\bFinal\s+Adjusted\s+CII\s+Score\s*[:=-]?\s*(\d+(?:\.\d+)?)/i,
      /\bCII\s+Index\s+Score\s*[:=-]?\s*(\d+(?:\.\d+)?)/i,
      /\bCII\s+Score\s*[:=-]?\s*(\d+(?:\.\d+)?)/i,
    ];
    for (const pattern of patterns) {
      const match = summary.match(pattern);
      const score = match?.[1] ? readScore(match[1]) : null;
      if (score !== null) return score;
    }

    return null;
  }

  /** Admin-only: canonical Master AI Prompt input payload (no legacy CII / CNIC). */
  async buildAiEvaluationPayload(reportId: string) {
    const report = await this.studentReportsRepository.findOne({
      where: { id: reportId },
      relations: ['student', 'opportunity'],
    });
    if (!report) {
      throw new NotFoundException('Report not found');
    }

    const projectKey = report.opportunityId || report.project_id;
    const attendanceLogs = await this.attendanceLogsRepository.find({
      where: {
        participant: { studentId: report.studentId },
        projectId: projectKey,
      },
      order: { dateOfEngagement: 'ASC', startTime: 'ASC' },
    });

    const hydratedSection1 = {
      ...(report.section1 ?? {}),
      team_members:
        await this.engagementService.getProjectTeamForReportDossier(projectKey),
      attendance_logs:
        attendanceLogs.length > 0
          ? attendanceLogs.map((log) => ({
              id: log.id,
              participantId: log.participantId,
              date: log.dateOfEngagement,
              start_time: log.startTime,
              end_time: log.endTime,
              location: log.organizationName,
              location_pin:
                (log as { locationPin?: string | null }).locationPin ?? null,
              activity_type: log.activityType,
              description: log.description,
              hours: hoursFromAttendanceLog(
                log as unknown as Record<string, unknown>,
              ),
              evidence_url: log.evidenceUrl,
              entryStatus: log.entryStatus,
              approval_status:
                (log as { approvalStatus?: string | null }).approvalStatus ??
                null,
            }))
          : report.section1?.attendance_logs || [],
    };

    const payloadReport = Object.assign(new StudentReport(), report, {
      section1: hydratedSection1,
    });

    return {
      success: true,
      data: buildCielPkAiEvaluationPayload(payloadReport),
    };
  }

  /** Admin-only: persist regenerated Section 11 AI audit + CII score. */
  async updateReportAiScore(
    reportId: string,
    body: {
      section11?: Record<string, unknown>;
      cii_index?: Record<string, unknown>;
    },
  ) {
    const report = await this.studentReportsRepository.findOne({
      where: { id: reportId },
      relations: ['student', 'opportunity'],
    });

    if (!report) {
      throw new NotFoundException('Report not found');
    }

    const lockedStatus = String(report.status || '').toLowerCase();
    if (
      report.ciiV45Lock ||
      lockedStatus === 'verified' ||
      lockedStatus === 'paid'
    ) {
      throw new BadRequestException(
        'This report is already CII-locked or verified; its AI score can no longer be overwritten. Unlock the report first.',
      );
    }

    const incomingSection11 =
      body.section11 && typeof body.section11 === 'object'
        ? body.section11
        : {};
    const mergedSection11: Record<string, unknown> = {
      ...((report.section11 as Record<string, unknown> | null | undefined) ??
        {}),
      ...incomingSection11,
    };

    if (body.cii_index && typeof body.cii_index === 'object') {
      mergedSection11.cii_index = body.cii_index;
    }

    const score = this.resolveCiiScoreFromPayload(
      mergedSection11,
      body.cii_index ?? null,
    );
    if (score !== null) {
      mergedSection11.ai_generated_impact_score = score;
    }

    report.section11 = mergedSection11 as StudentReport['section11'];
    const aiScoreUpdate = await this.studentReportsRepository
      .createQueryBuilder()
      .update(StudentReport)
      .set({ section11: report.section11 })
      .where('id = :id', { id: report.id })
      .andWhere('"ciiV45Lock" IS NULL')
      .andWhere("status NOT IN ('verified', 'paid')")
      .execute();
    if (!aiScoreUpdate.affected) {
      throw new BadRequestException(
        'This report was just locked or verified by another reviewer; the AI score was not saved.',
      );
    }

    return this.formatReportResponse(report, undefined, {
      allProjectAttendance: true,
    });
  }
}
