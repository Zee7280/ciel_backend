import { academicDepartmentsMatch } from '../common/academic-department.util';
import {
  isPartnerCreatedOpportunity,
  resolvePartnerContact,
} from '../opportunities/opportunity-partner-contact.util';
import { randomInt, randomUUID } from 'crypto';
import {
  resolveTeamSeatCap,
  teamSizeCapError,
} from '../engagement/team-capacity.util';
import {
  isPrivateTeamOpportunity,
  PRIVATE_TEAM_APPLY_BLOCKED_MESSAGE,
} from '../opportunities/team-mode.util';
import { seatsUnavailableMessage } from '../opportunities/seat-capacity.util';
import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, FindOptionsWhere, In, IsNull, Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { UserRole } from '../users/enums/user-role.enum';
import { Opportunity } from '../opportunities/entities/opportunity.entity';
import { CreateOpportunityDto } from '../opportunities/dto/create-opportunity.dto';
import { Timesheet } from '../timesheets/entities/timesheet.entity';
import { ApplyOpportunityDto } from './dto/apply-opportunity.dto';

import { Participation } from '../engagement/entities/participant.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { NpeRankingSnapshot } from '../ranking/entities/npe-ranking-snapshot.entity';
import { Otp } from './entities/otp.entity';
import { UsersService } from '../users/users.service';
import { MailService } from '../mail/mail.service';
import { EngagementService } from '../engagement/engagement.service';
import {
  enrollmentLooksLikeTeam,
  findCanonicalTeamLeadStudentId,
  findPreferredProjectEnrollment,
  loadSameTeamParticipations,
  resolveCanonicalLeadStudentIdForViewer,
} from '../engagement/team-lead-canonical.util';
import {
  opportunityHasActionablePartnerForAttendance,
  resolveEffectiveAttendanceApproverType,
} from '../engagement/attendance-approver.util';
import {
  participationPhaseLabel,
  resolveParticipationPhase,
} from './participation-phase.util';
import {
  LINE_STATUS,
  OpportunityWorkflowService,
  WORKFLOW_STAGE,
} from '../opportunities/opportunity-workflow.service';
import {
  OpportunitiesService,
  OpportunityDetailViewer,
} from '../opportunities/opportunities.service';
import { redactOpportunityContactDetails } from '../opportunities/opportunity-secrets.util';
import {
  REPORTING_WINDOW_CLOSED_MESSAGE,
  canJoinOrApply,
  resolveLifecyclePhase,
} from '../opportunities/opportunity-timeline.util';
import type { TimelineLike } from '../opportunities/opportunity-timeline.util';
import { buildOpportunityApprovalTracker } from '../opportunities/opportunity-approval-tracker.util';
import { buildOpportunityDetailView } from '../opportunities/opportunity-detail-view.util';
import {
  buildStudentBrowseListingFields,
  classifyBrowseCreator,
  countBrowsePaths,
} from '../opportunities/student-browse-listing.util';
import { purifyStudentOpportunityContent } from '../opportunities/opportunity-content-purify.util';
import { OpportunityApplicationsService } from '../opportunities/opportunity-applications.service';
import {
  applyCanonicalPrivateCandidatePhone,
  isPrivateCandidateDto,
  isPrivateCandidateOpportunity,
} from '../opportunities/private-candidate.util';
import { isTeamApplyFromParticipationAndMembers } from '../opportunities/apply-team-payload.util';
import {
  collectOpportunityDepartmentAllowlist,
  collectOpportunityUniversityAllowlist,
  participationScopeError,
  universityNamesMatch,
} from '../opportunities/university-scope.util';
import { isReportPartnerStepSatisfied } from '../reports/report-partner-approval.util';
import { StudentReport } from '../reports/entities/student-report.entity';
import {
  isCommunityAwardMedalReport,
  resolveDisplayCii,
  resolveReportDisplayHours,
  type ReportFlashSource,
} from '../reports/community-award.util';
import { StudentReportsService } from '../reports/student-reports.service';
import { ReportPartnerApprovalSettingsService } from '../reports/report-partner-approval-settings.service';
import { StudentApplyMaintenanceService } from '../opportunities/student-apply-maintenance.service';
import {
  applyGateWithoutSettings,
  type ApplyMaintenanceState,
} from '../opportunities/student-apply-maintenance.util';
import { canonicalizePhoneInput } from '../common/phone-e164.util';

/*
 * The Opportunity entity declares its JSON columns as `any`. These are the shapes this service
 * actually reads from them (typing only — no runtime coercion is added).
 */
type OpportunityTimelineJson = {
  start_date?: string | null;
  end_date?: string | Date | null;
  expected_hours?: number | null;
  volunteers_required?: number | null;
};
type OpportunitySdgInfoJson = { sdg_id?: string | null };
type OpportunityObjectivesJson = { description?: string | null };
type OpportunityLocationJson = { city?: string | null };
type ParticipationScopeJson = {
  rule?: string;
  university_names?: string[];
  creator_university_name?: string;
  department_restriction?: {
    scope?: string;
    departments?: string[];
  } | null;
};

function timelineOf(
  opportunity: Opportunity | null | undefined,
): OpportunityTimelineJson | null | undefined {
  return opportunity?.timeline as OpportunityTimelineJson | null | undefined;
}

/** Teammate row as sent by the apply form (free-form JSON; fields are validated where read). */
type TeamMemberRow = Record<string, unknown> & {
  name?: unknown;
  email?: unknown;
  cnic?: unknown;
  mobile?: unknown;
  university?: unknown;
  program?: unknown;
  department?: unknown;
};

/** Same coercion as `String(value)`, spelled out so the type-checker can see each branch. */
function coerceToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'symbol' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  return String(value as { toString(): string });
}

/** Browse-list query (`GET/POST /students/opportunities`); unknown keys pass through untouched. */
export type StudentOpportunitiesQuery = {
  sdg?: string | null;
  location?: string | null;
  type?: string | null;
  status?: string | null;
  page?: number | string;
  limit?: number | string;
  student_id?: string;
  studentId?: string;
  [key: string]: unknown;
};

@Injectable()
export class StudentsService {
  private readonly logger = new Logger(StudentsService.name);

  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    @InjectRepository(Opportunity)
    private opportunitiesRepository: Repository<Opportunity>,
    @InjectRepository(Timesheet)
    private timesheetsRepository: Repository<Timesheet>,
    @InjectRepository(Participation)
    private participantRepository: Repository<Participation>,
    @InjectRepository(StudentReport)
    private studentReportsRepository: Repository<StudentReport>,
    @InjectRepository(Organization)
    private orgRepository: Repository<Organization>,
    @InjectRepository(Otp)
    private otpRepository: Repository<Otp>,
    private usersService: UsersService,
    private mailService: MailService,
    private engagementService: EngagementService,
    private readonly opportunityWorkflow: OpportunityWorkflowService,
    private readonly opportunitiesService: OpportunitiesService,
    private readonly opportunityApplicationsService: OpportunityApplicationsService,
    private readonly studentReportsService: StudentReportsService,
    private readonly reportPartnerApprovalSettings: ReportPartnerApprovalSettingsService,
    @Optional()
    private readonly studentApplyMaintenance?: StudentApplyMaintenanceService,
    @Optional()
    @InjectRepository(NpeRankingSnapshot)
    private readonly npeSnapshots?: Repository<NpeRankingSnapshot>,
  ) {}

  /**
   * Official published NPE standings per report: the latest national snapshot and the latest
   * snapshot of whichever university scope ranked it. Never throws (the live CII view must keep working).
   */
  private async loadOfficialStandings(reportIds: string[]): Promise<
    Map<
      string,
      {
        national: {
          rank: number;
          of: number;
          score: number;
          publishedAt: string;
        } | null;
        university: {
          rank: number;
          of: number;
          score: number;
          publishedAt: string;
        } | null;
      }
    >
  > {
    const out = new Map<string, { national: any; university: any }>();
    if (!this.npeSnapshots || !reportIds.length) return out;
    try {
      const latest: NpeRankingSnapshot[] = await this.npeSnapshots
        .createQueryBuilder('s')
        .distinctOn(['s.scope'])
        .orderBy('s.scope')
        .addOrderBy('s.publishedAt', 'DESC')
        .getMany();
      const wanted = new Set(reportIds);
      for (const snap of latest) {
        const isNational = snap.scope === 'national';
        for (const row of snap.standings || []) {
          if (!wanted.has(row.reportId)) continue;
          const entry = out.get(row.reportId) ?? {
            national: null,
            university: null,
          };
          const band = {
            rank: row.rank,
            of: snap.standings.length,
            score: row.excellenceScore,
            publishedAt: snap.publishedAt.toISOString(),
          };
          if (isNational) entry.national = band;
          else entry.university = band;
          out.set(row.reportId, entry);
        }
      }
    } catch {
      return new Map();
    }
    return out;
  }

  private async loadApplyMaintenanceState(): Promise<ApplyMaintenanceState | null> {
    if (!this.studentApplyMaintenance) return null;
    try {
      return await this.studentApplyMaintenance.getState();
    } catch {
      return null;
    }
  }

  private applyGateFields(
    opportunity: Opportunity,
    state: ApplyMaintenanceState | null,
  ) {
    if (!this.studentApplyMaintenance || !state) {
      return applyGateWithoutSettings(opportunity);
    }
    return this.studentApplyMaintenance.decorateOpportunity(opportunity, state);
  }

  private applyMaintenancePayload(state: ApplyMaintenanceState | null) {
    if (!state) return undefined;
    return {
      enabled: state.maintenanceEnabled,
      message: state.maintenanceMessage,
    };
  }

  private normalize(str?: string | null) {
    return (str || '').trim().toLowerCase();
  }

  private async getOccupiedSeats(opportunityId: string): Promise<number> {
    const participationSeats = await this.participantRepository.count({
      where: {
        projectId: opportunityId,
        status: In([
          'pending',
          'accepted',
          'approved',
          'verified',
          'paid',
          'pending_payment_approval',
          'pending_ciel_approval',
          'pending_faculty_approval',
        ]),
      },
    });
    const pipelineSeats =
      await this.opportunityApplicationsService.countSeatsInFlight(
        opportunityId,
      );
    return participationSeats + pipelineSeats;
  }

  private readonly liveOpportunityStatuses = [
    'active',
    'live',
    'open',
    'recruiting',
  ];

  private normalizeOpportunityStatus(status?: string | null): string | null {
    const normalized = this.normalize(status);
    if (!normalized) return null;
    if (this.liveOpportunityStatuses.includes(normalized)) return 'live';
    if (['completed', 'complete', 'verified', 'finalized'].includes(normalized))
      return 'completed';
    if (
      [
        'closed',
        'inactive',
        'draft',
        'rejected',
        'cancelled',
        'canceled',
      ].includes(normalized)
    ) {
      return 'closed';
    }
    return normalized;
  }

  private normalizeApplicationStatus(status?: string | null): string | null {
    const normalized = this.normalize(status);
    if (!normalized) return null;
    if (
      [
        'pending',
        'pending_payment_approval',
        'pending_ciel_approval',
        'pending_faculty_approval',
      ].includes(normalized)
    ) {
      return 'pending_approval';
    }
    if (normalized === 'verified') return 'verified';
    if (['approved', 'accepted', 'paid', 'finalized'].includes(normalized)) {
      return 'approved';
    }
    if (
      ['rejected', 'not_approved', 'denied', 'declined'].includes(normalized)
    ) {
      return 'rejected';
    }
    if (normalized === 'withdrawn') return 'withdrawn';
    return normalized;
  }

  /** Participation rows that mean the student is already in (or past) the program — block another apply. */
  private isParticipationActivelyEnrolled(status?: string | null): boolean {
    if (!status) return false;
    return ['approved', 'verified', 'accepted', 'finalized', 'paid'].includes(
      status,
    );
  }

  private isParticipationPendingPipeline(status?: string | null): boolean {
    if (!status) return false;
    return [
      'pending',
      'pending_payment_approval',
      'pending_ciel_approval',
      'pending_faculty_approval',
    ].includes(status);
  }

  private async findLatestParticipationForProjectAndMemberEmail(
    projectId: string,
    emailNorm: string,
  ): Promise<Participation | null> {
    const user = await this.usersRepository
      .createQueryBuilder('u')
      .where("LOWER(TRIM(COALESCE(u.email, ''))) = :em", { em: emailNorm })
      .getOne();

    const qb = this.participantRepository
      .createQueryBuilder('p')
      .where('p.projectId = :projectId', { projectId })
      .andWhere(
        new Brackets((w) => {
          w.where("LOWER(TRIM(COALESCE(p.email, ''))) = :emailNorm", {
            emailNorm,
          });
          if (user?.id) {
            w.orWhere('p.studentId = :studentId', { studentId: user.id });
          }
        }),
      )
      .orderBy('p.createdAt', 'DESC');

    return qb.getOne();
  }

  /**
   * Block listing someone who already has a participation row on this project (another team / solo),
   * except when their only row was rejected (re-apply path).
   */
  private async assertTeamMembersNotAlreadySeatedOnOpportunity(
    opportunityId: string,
    members: TeamMemberRow[],
  ): Promise<void> {
    for (const member of members) {
      const raw = typeof member?.email === 'string' ? member.email.trim() : '';
      const emailNorm = raw.toLowerCase();
      if (!emailNorm) continue;
      const row = await this.findLatestParticipationForProjectAndMemberEmail(
        opportunityId,
        emailNorm,
      );
      if (!row) continue;
      if (row.status === 'rejected') continue;
      const label = raw || emailNorm;
      if (this.isParticipationActivelyEnrolled(row.status)) {
        throw new BadRequestException(
          `Team member ${label} is already enrolled on this opportunity.`,
        );
      }
      if (this.isParticipationPendingPipeline(row.status)) {
        throw new BadRequestException(
          `Team member ${label} already has a pending seat on this opportunity.`,
        );
      }
      throw new BadRequestException(
        `Team member ${label} is already associated with this opportunity.`,
      );
    }
  }

  private isLiveOpportunityStatus(status?: string | null): boolean {
    return this.normalizeOpportunityStatus(status) === 'live';
  }

  private safeDashboardNumber(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  private resolveDisplayNameForUser(user: User): string {
    const fromUser = typeof user.name === 'string' ? user.name.trim() : '';
    if (fromUser) return fromUser;
    const fromOrg =
      user.organization?.contactName != null
        ? String(user.organization.contactName).trim()
        : '';
    return fromOrg || '';
  }

  private resolvePhoneForUser(user: User): string {
    const org = user.organization;
    return (
      (typeof user.phone === 'string' && user.phone.trim()) ||
      (org?.contactPhone && String(org.contactPhone).trim()) ||
      ''
    );
  }

  /**
   * Aligns with opportunity submission `ensureProfileComplete` checks for students
   * so completion % matches the same required fields (including conditional CNIC / profile verification flags).
   */
  private computeStudentProfileCompletion(user: User): {
    completed_required_fields: number;
    total_required_fields: number;
    profile_completion_percent: number;
  } {
    const satisfied: boolean[] = [];
    satisfied.push(Boolean(this.resolveDisplayNameForUser(user)));
    satisfied.push(Boolean(this.resolvePhoneForUser(user)));
    satisfied.push(
      Boolean(typeof user.email === 'string' && user.email.trim()),
    );
    satisfied.push(Boolean(typeof user.city === 'string' && user.city.trim()));
    satisfied.push(
      Boolean(
        (typeof user.university === 'string' && user.university.trim()) ||
        (typeof user.institution === 'string' && user.institution.trim()),
      ),
    );
    satisfied.push(
      Boolean(typeof user.department === 'string' && user.department.trim()),
    );
    if (user.requires_cnic) {
      satisfied.push(
        Boolean(typeof user.cnic === 'string' && user.cnic.trim()),
      );
    }
    if (user.requires_profile_verification) {
      satisfied.push(user.profile_verified === true);
    }
    const total_required_fields = satisfied.length;
    const completed_required_fields = satisfied.filter(Boolean).length;
    const profile_completion_percent =
      total_required_fields === 0
        ? 100
        : Math.round((completed_required_fields / total_required_fields) * 100);
    return {
      completed_required_fields,
      total_required_fields,
      profile_completion_percent,
    };
  }

  /** Uses `timeline.expected_hours` when positive, otherwise the opportunity `requiredHours` column. */
  private resolveRequiredHoursPerStudent(
    project: Opportunity | null | undefined,
  ): number {
    if (!project) return 0;
    const fromTimeline = this.safeDashboardNumber(
      timelineOf(project)?.expected_hours,
    );
    if (fromTimeline > 0) return fromTimeline;
    return this.safeDashboardNumber(project.requiredHours);
  }

  /**
   * Bucket key for counting peers on the same project team (`team_id` or shared application batch).
   * Individual participations are counted alone.
   */
  private participationTeamBucketKey(
    p: Pick<
      Participation,
      'id' | 'participationMode' | 'teamId' | 'applicationId'
    >,
  ): string {
    if (p.participationMode !== 'team') {
      return `ind:${p.id}`;
    }
    const tid = typeof p.teamId === 'string' ? p.teamId.trim() : '';
    if (tid) return `tid:${tid}`;
    if (p.applicationId) return `aid:${p.applicationId}`;
    return `ind:${p.id}`;
  }

  /**
   * Full roster for My Projects team modal: same join batch (`applicationId`) and, for team applies,
   * everyone with the same `teamId` on the project (teammates sometimes lack `applicationId`).
   */
  private async participationRowsForStudentProjectTeam(
    app: Participation,
  ): Promise<Participation[]> {
    const projectId = app.projectId;
    const merged = new Map<string, Participation>();

    if (app.applicationId) {
      const byApplication = await this.participantRepository.find({
        where: { projectId, applicationId: app.applicationId },
      });
      for (const row of byApplication) {
        merged.set(row.id, row);
      }
    }

    const teamId = typeof app.teamId === 'string' ? app.teamId.trim() : '';
    // Same-project roster by team slug — do not require participationMode === 'team' on every row (defaults stay `individual`).
    if (teamId) {
      const byTeam = await this.participantRepository.find({
        where: { projectId, teamId },
      });
      for (const row of byTeam) {
        merged.set(row.id, row);
      }
    }

    if (app.applicationId) {
      const payloadEmails =
        await this.opportunityApplicationsService.findApplyPayloadTeamMemberEmails(
          app.applicationId,
        );
      if (payloadEmails.length > 0) {
        const byEmail = await this.participantRepository
          .createQueryBuilder('p')
          .where('p.projectId = :projectId', { projectId })
          .andWhere("LOWER(TRIM(COALESCE(p.email, ''))) IN (:...emails)", {
            emails: payloadEmails,
          })
          .getMany();
        for (const row of byEmail) {
          merged.set(row.id, row);
        }
      }
    }

    if (merged.size === 0) {
      return [app];
    }

    return Array.from(merged.values()).sort((a, b) => {
      if (a.isTeamLead !== b.isTeamLead) {
        return a.isTeamLead ? -1 : 1;
      }
      return (a.fullName || '').localeCompare(b.fullName || '');
    });
  }

  /**
   * Admin pending participation queue (`findPendingApplications`): team roster aligned with browse queue shape.
   */
  async getAdminTeamRosterForParticipation(participationId: string): Promise<{
    team_member_count: number;
    team_members: { name: string; email: string; is_team_lead: boolean }[];
  } | null> {
    const app = await this.participantRepository.findOne({
      where: { id: participationId },
    });
    if (!app || app.participationMode !== 'team') {
      return null;
    }
    const rows = await this.participationRowsForStudentProjectTeam(app);
    const team_members = rows.map((row) => ({
      name: (row.fullName || '').trim() || '—',
      email: (row.email || '').trim() || '—',
      is_team_lead: !!row.isTeamLead,
    }));
    return {
      team_member_count: team_members.length,
      team_members,
    };
  }

  /** Labels include keywords the student dashboard UI derives from when overview is absent. */
  private participationToDashboardStatus(
    status: string | null | undefined,
  ): string {
    switch (status) {
      case 'pending':
      case 'pending_payment_approval':
      case 'pending_ciel_approval':
      case 'pending_faculty_approval':
        return 'Pending approval';
      case 'paid':
        return 'Payment received — active';
      case 'approved':
      case 'accepted':
        return 'Active — in progress';
      case 'verified':
        return 'Verified — in progress';
      case 'finalized':
        return 'Completed';
      case 'rejected':
        return 'Rejected';
      default:
        return 'In progress';
    }
  }

  /**
   * Public `report_status` for dashboard lists (distinct from legacy DB-only labels).
   * `pending_payment` is only for private-candidate fee gateway. University fee is paused.
   */
  private dashboardPublicReportStatus(
    raw: string | null | undefined,
    partnerStatus?: string | null,
    opportunity?: Opportunity | null,
  ): string | null {
    if (!raw) return null;
    if (raw === 'continue') return 'draft';
    if (isPrivateCandidateOpportunity(opportunity)) {
      if (raw === 'payment_pending' || raw === 'submitted')
        return 'pending_payment';
    } else if (
      raw === 'payment_pending' ||
      raw === 'pending_payment' ||
      raw === 'payment_under_review'
    ) {
      return 'submitted';
    }
    if (raw === 'payment_under_review') return 'payment_under_review';
    return raw;
  }

  private reportProjectKey(report: StudentReport): string | null {
    const k = report.opportunityId || report.project_id;
    return k ? String(k) : null;
  }

  private normalizeBarHeights(values: number[]): number[] {
    if (!values.length) return [];
    const max = Math.max(...values.map((v) => this.safeDashboardNumber(v)), 1);
    return values.map((h) =>
      Math.min(100, Math.round((this.safeDashboardNumber(h) / max) * 100)),
    );
  }

  private buildHoursActivityBars(timesheets: Timesheet[], weeks = 8): number[] {
    const buckets: number[] = new Array<number>(weeks).fill(0);
    const now = Date.now();
    const msWeek = 7 * 24 * 60 * 60 * 1000;
    for (const t of timesheets) {
      const created = t.createdAt ? new Date(t.createdAt).getTime() : now;
      const weekIdx = Math.floor((now - created) / msWeek);
      if (weekIdx >= 0 && weekIdx < weeks) {
        buckets[weeks - 1 - weekIdx] += this.safeDashboardNumber(t.hours);
      }
    }
    return this.normalizeBarHeights(buckets);
  }

  private buildCompletedActivityBars(
    reports: StudentReport[],
    months = 6,
  ): number[] {
    const buckets: number[] = new Array<number>(months).fill(0);
    const now = new Date();
    for (const r of reports) {
      if (!['paid', 'verified'].includes(r.status)) continue;
      const d = r.submission_date
        ? new Date(r.submission_date)
        : new Date(r.updatedAt);
      const monthDiff =
        (now.getFullYear() - d.getFullYear()) * 12 +
        (now.getMonth() - d.getMonth());
      if (monthDiff >= 0 && monthDiff < months) {
        buckets[months - 1 - monthDiff] += 1;
      }
    }
    return this.normalizeBarHeights(buckets);
  }

  private getWorkflowResponseFields(opportunity: Opportunity) {
    const tracker = buildOpportunityApprovalTracker(opportunity);
    return {
      workflow_stage: opportunity.workflowStage ?? null,
      faculty_approval_status: opportunity.facultyApprovalStatus ?? null,
      partner_approval_status: opportunity.partnerApprovalStatus ?? null,
      admin_approval_status: opportunity.adminApprovalStatus ?? null,
      public_code: tracker.public_code,
      linked_draft: tracker.linked_draft,
      currently_with: tracker.currently_with,
      currently_with_role: tracker.currently_with_role,
      next_step: tracker.next_step,
      waiting_since: tracker.waiting_since,
      approval_route: tracker.route,
      approval_checklist: tracker.checklist,
    };
  }

  private getApiOpportunityStatus(opportunity: Opportunity): string | null {
    if (opportunity.workflowStage === 'live' && opportunity.admin_approved)
      return 'live';
    if (
      opportunity.workflowStage === 'pending_faculty' ||
      opportunity.workflowStage === 'pending_partner' ||
      opportunity.workflowStage === 'pending_admin' ||
      (opportunity.workflowStage === 'live' && !opportunity.admin_approved)
    ) {
      return 'pending_verification';
    }
    if (opportunity.workflowStage === 'rejected') return 'rejected';
    if (opportunity.workflowStage === 'revision') return 'revision';
    const normalized = this.normalizeOpportunityStatus(opportunity.status);
    if (
      (normalized === 'live' || normalized === 'active') &&
      !opportunity.admin_approved
    ) {
      return 'pending_approval';
    }
    return normalized;
  }

  /**
   * Same rules as before; returns a clear message when the student cannot apply (for API / UI).
   */
  private getOpportunityEligibility(
    user: User,
    opp: Opportunity,
  ): { eligible: true } | { eligible: false; message: string } {
    const userUniversity = this.normalize(
      user.university || user.institution || user.orgName,
    );
    const userDept = this.normalize(user.department || user.major);

    const restrictedListMsg =
      'This opportunity is limited to certain universities. Update your profile university so it matches the allowed institution, or choose a different opportunity.';

    // Backward compatibility: restricted_universities
    if (opp.restricted_universities && opp.restricted_universities.length > 0) {
      if (
        !opp.restricted_universities.some((u) =>
          universityNamesMatch(u, userUniversity),
        )
      ) {
        if (!userUniversity) {
          return {
            eligible: false,
            message:
              'Add your university to your profile first. This opportunity is only open to students from selected universities.',
          };
        }
        return { eligible: false, message: restrictedListMsg };
      }
    }

    const scope = opp.participation_scope as
      | ParticipationScopeJson
      | null
      | undefined;
    if (!scope) return { eligible: true };

    const rule = scope.rule;
    const uniNames: string[] = scope.university_names || [];
    const creatorUni = scope.creator_university_name || '';
    const deptScope = scope.department_restriction?.scope || 'all';
    const departments: string[] =
      scope.department_restriction?.departments || [];

    // Spelling-tolerant: "BNU" on a profile must still match "Beaconhouse National University (BNU)".
    const uniMatch = (names: string[]) =>
      names.some((n) => universityNamesMatch(n, userUniversity));
    const isCreatorUni = universityNamesMatch(creatorUni, userUniversity);
    // Profile holds an HEC programme ("BS Computer Science"); the listing holds a department or
    // BNU school. Compare through every spelling of the unit, never the raw strings.
    const deptMatch =
      deptScope === 'all' ||
      (!!userDept &&
        departments.some((d) => academicDepartmentsMatch(d, userDept)));

    const deptFail = (): { eligible: false; message: string } => {
      if (!userDept) {
        return {
          eligible: false,
          message:
            'This opportunity is limited to selected departments. Add your department or major in your profile, then try again.',
        };
      }
      return {
        eligible: false,
        message:
          'This opportunity is limited to selected departments, and your department or major is not on the allowed list for this activity.',
      };
    };

    const uniNotInList = (): { eligible: false; message: string } => {
      if (!userUniversity) {
        return {
          eligible: false,
          message:
            'Add your university to your profile first. This opportunity is only open to students from specific institutions.',
        };
      }
      return {
        eligible: false,
        message:
          'This opportunity is only open to students from specific institutions, and your profile university does not match the allowed list.',
      };
    };

    const ownUniFail = (): { eligible: false; message: string } => {
      const label = creatorUni.trim() || 'the host university';
      if (!userUniversity) {
        return {
          eligible: false,
          message: `Add your university to your profile. This opportunity is only for students at ${label}.`,
        };
      }
      return {
        eligible: false,
        message: `This opportunity is only for students at ${label}. Update your profile university if yours is the same institution (spelling must match), or choose another opportunity.`,
      };
    };

    switch (rule) {
      case 'open_all_universities':
        return deptMatch ? { eligible: true } : deptFail();
      case 'restricted_specific_universities':
        if (!uniMatch(uniNames)) return uniNotInList();
        return deptMatch ? { eligible: true } : deptFail();
      case 'own_university_only':
        if (!userUniversity || !isCreatorUni) return ownUniFail();
        return deptMatch ? { eligible: true } : deptFail();
      case 'departments_across_universities':
        if (!uniMatch(uniNames)) return uniNotInList();
        return deptMatch ? { eligible: true } : deptFail();
      case 'own_university_departments':
        if (!userUniversity || !isCreatorUni) return ownUniFail();
        return deptMatch ? { eligible: true } : deptFail();
      default:
        return { eligible: true };
    }
  }
  // Verification
  async sendTeamMemberOtp(
    email: string,
    projectId?: string,
    blockIfOnRoster = false,
    requireRegisteredAccount = false,
  ) {
    const emailNorm = String(email || '')
      .trim()
      .toLowerCase();
    if (!emailNorm) {
      throw new BadRequestException('Email is required');
    }
    const projectKey = String(projectId || '').trim();

    // Report-stage teammate add: the seat is listed in the teammate's own dashboard by their
    // account, so the email must belong to a registered CIEL account before any code is sent.
    // (Apply-stage teammates may still be invited by email and are linked when they sign up.)
    if (requireRegisteredAccount) {
      const account = await this.usersRepository
        .createQueryBuilder('u')
        .where('LOWER(TRIM(u.email)) = :emailNorm', { emailNorm })
        .getOne();
      if (!account) {
        throw new BadRequestException(
          EngagementService.teammateHasNoAccountMessage(emailNorm),
        );
      }
    }
    // Only teammate-add flows opt in. Self-verify / team-lead OTP must still
    // work after the student already has a participation row.
    if (projectKey && blockIfOnRoster) {
      try {
        const existingSeat = await this.participantRepository
          .createQueryBuilder('p')
          .where('p.projectId = :projectId', { projectId: projectKey })
          .andWhere("LOWER(TRIM(COALESCE(p.email, ''))) = :emailNorm", {
            emailNorm,
          })
          .andWhere("LOWER(COALESCE(p.status, '')) NOT IN (:...deadStatuses)", {
            deadStatuses: ['rejected', 'withdrawn', 'cancelled', 'removed'],
          })
          .getOne();
        if (existingSeat) {
          throw new BadRequestException(
            existingSeat.isTeamLead
              ? 'This email is already used by the team lead on this project. Each member must register with their own email address.'
              : 'This email is already on this team. Each student can appear only once.',
          );
        }
      } catch (err) {
        // A genuine duplicate-seat match must still block (rethrow it as-is). Anything else
        // (e.g. a malformed projectId the DB can't compare) must not turn a routine OTP send
        // into an opaque 500 — skip the roster pre-check rather than failing the whole request.
        if (err instanceof BadRequestException) throw err;
        this.logger.warn(
          `Roster duplicate-email check failed for project ${projectKey}: ${(err as Error)?.message || err}`,
        );
      }
    }

    // Teammate-add on a university-restricted listing: the person must already have a CIEL account
    // whose profile university is inside the scope. Declared text alone is not trusted, and no code
    // is sent to an address that could never be seated. Fails here, before the student types
    // anything further.
    if (
      projectKey &&
      blockIfOnRoster &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        projectKey,
      )
    ) {
      try {
        const scopedOpp = await this.opportunitiesRepository.findOne({
          where: { id: projectKey },
        });
        if (
          scopedOpp &&
          (collectOpportunityUniversityAllowlist(scopedOpp).length > 0 ||
            collectOpportunityDepartmentAllowlist(scopedOpp).length > 0)
        ) {
          const teammate = await this.usersRepository
            .createQueryBuilder('u')
            .where('LOWER(TRIM(u.email)) = :emailNorm', { emailNorm })
            .getOne();
          const reason = this.teammateScopeProblem(
            teammate,
            scopedOpp,
            emailNorm,
          );
          if (reason) throw new BadRequestException(reason);
        }
      } catch (err) {
        // A real "cannot join" answer must reach the student; an infrastructure hiccup must not turn a
        // routine OTP send into a 500 (the apply step re-checks the same rule).
        if (err instanceof BadRequestException) throw err;
        this.logger.warn(
          `Teammate scope pre-check failed for project ${projectKey}: ${(err as Error)?.message || err}`,
        );
      }
    }

    const OTP_TTL_MS = 600_000;
    const OTP_RESEND_COOLDOWN_MS = 120_000;
    let otp = '';

    try {
      const existing = await this.otpRepository.findOne({
        where: { email: emailNorm, projectId: projectKey || IsNull() },
        order: { verifiedAt: 'DESC' },
      });
      if (existing && existing.expiresAt > new Date()) {
        const lastSentAt = existing.expiresAt.getTime() - OTP_TTL_MS;
        if (Date.now() - lastSentAt < OTP_RESEND_COOLDOWN_MS) {
          return { success: true, message: 'OTP sent successfully' };
        }
      }

      otp = randomInt(100000, 1_000_000).toString();
      const expiresAt = new Date(Date.now() + OTP_TTL_MS);
      // A resend issues a new code but does not revoke an earlier confirmation for this project —
      // otherwise a second request (student self-verifying, lead resending) would silently break a
      // teammate the lead already verified in an open dialog.
      if (existing) {
        existing.otp = otp;
        existing.expiresAt = expiresAt;
        await this.otpRepository.save(existing);
      } else {
        await this.otpRepository.save(
          this.otpRepository.create({
            email: emailNorm,
            otp,
            expiresAt,
            projectId: projectKey || null,
          }),
        );
      }
    } catch (err) {
      this.logger.error(
        `Failed to persist OTP record for ${emailNorm}: ${(err as Error)?.message || err}`,
      );
      throw new BadRequestException(
        'Failed to send verification code. Please try again in a moment.',
      );
    }

    try {
      await this.mailService.sendTeamMemberOtp(email, otp);
    } catch {
      // mail.service.ts now rethrows on send failure instead of swallowing it — surface a clear
      // error here rather than telling the caller "sent" when the email never went out.
      throw new BadRequestException(
        'Failed to send verification code. Please try again in a moment.',
      );
    }

    return { success: true, message: 'OTP sent successfully' };
  }

  /**
   * Why a teammate cannot join a university-restricted listing, or null when they can. The check
   * uses the account's own profile university (not what the applicant typed for them).
   */
  private teammateScopeProblem(
    teammate: User | null | undefined,
    opportunity: Opportunity,
    emailNorm: string,
  ): string | null {
    if (!teammate) {
      return `${emailNorm} has no CIEL student account. This opportunity is limited to selected universities, so every teammate must register on CIEL first.`;
    }
    return participationScopeError(
      {
        university: teammate.university || teammate.institution,
        department: teammate.department || teammate.major,
      },
      opportunity,
      teammate.name || emailNorm,
    );
  }

  async confirmTeamMemberOtp(email: string, otp: string) {
    const emailNorm = String(email || '')
      .trim()
      .toLowerCase();
    if (!emailNorm || !String(otp || '').trim()) {
      throw new BadRequestException('Email and OTP required');
    }

    let record: Otp | null;
    try {
      record = await this.otpRepository.findOne({
        where: { email: emailNorm, otp },
        order: { expiresAt: 'DESC' },
      });
    } catch (err) {
      this.logger.error(
        `Failed to look up OTP record for ${emailNorm}: ${(err as Error)?.message || err}`,
      );
      throw new BadRequestException(
        'Could not verify the code right now. Please try again.',
      );
    }

    if (!record) {
      throw new BadRequestException('Invalid OTP');
    }

    if (record.expiresAt < new Date()) {
      throw new BadRequestException('OTP has expired');
    }

    // Success. Burn the code so it cannot be replayed, but keep the row as proof of verification —
    // apply and seat registration refuse a teammate email that has no recent verifiedAt.
    try {
      record.otp = '';
      record.expiresAt = new Date();
      record.verifiedAt = new Date();
      await this.otpRepository.save(record);
    } catch (err) {
      this.logger.error(
        `Verified OTP for ${emailNorm} but failed to record it: ${(err as Error)?.message || err}`,
      );
      throw new BadRequestException(
        'Could not record the verification right now. Please try again.',
      );
    }

    return { success: true, message: 'Email verified' };
  }

  /** How long a confirmed teammate OTP stays usable for apply / seat registration. */
  static readonly TEAM_MEMBER_OTP_VALID_MS = 24 * 60 * 60 * 1000;

  /** Every teammate on a team apply must have confirmed the OTP sent to their email (the dialog
   * enforces it, but the API is what actually hands out seats). */
  private async assertTeamMemberEmailsOtpVerified(
    emails: string[],
    projectId: string,
  ) {
    const unique = [
      ...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
    ];
    if (!unique.length) return;
    const rows = await this.otpRepository.find({
      where: { email: In(unique), projectId },
    });
    const cutoff = Date.now() - StudentsService.TEAM_MEMBER_OTP_VALID_MS;
    const verified = new Set(
      rows
        .filter(
          (r) => r.verifiedAt && new Date(r.verifiedAt).getTime() >= cutoff,
        )
        .map((r) => r.email.trim().toLowerCase()),
    );
    const missing = unique.filter((e) => !verified.has(e));
    if (missing.length) {
      throw new BadRequestException(
        `${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} not confirmed the email OTP yet. Send the code and confirm it before submitting.`,
      );
    }
  }

  async sendTeamMemberVerification(email: string) {
    try {
      await this.mailService.sendTeamMemberInvite(email);
    } catch (err) {
      this.logger.error(
        `Failed to send team-member invite to ${email}: ${(err as Error)?.message || err}`,
      );
      throw new BadRequestException(
        'Failed to send the invitation email. Please try again in a moment.',
      );
    }
    return { success: true, message: 'Verification email sent' };
  }

  /**
   * Team seats are sometimes created before (or without) the account link: the lead typed the email,
   * the OTP was confirmed, `student_id` stayed NULL. Every per-student listing keys on `student_id`,
   * so claim such rows for the signed-in account first — otherwise a teammate who is already logged
   * in never sees the project until they sign out and back in. Non-fatal: a failure here must not
   * take the dashboard down.
   */
  private async claimUnlinkedSeatsForStudent(userId: string): Promise<void> {
    if (!userId) return;
    try {
      if (
        typeof this.usersRepository?.findOne !== 'function' ||
        typeof this.engagementService?.linkOrphanParticipationsByEmail !==
          'function'
      ) {
        return;
      }
      const user = await this.usersRepository.findOne({
        where: { id: userId },
        select: ['id', 'email'],
      });
      if (!user?.email) return;
      await this.engagementService.linkOrphanParticipationsByEmail(
        userId,
        user.email,
      );
    } catch (err) {
      this.logger.warn(
        `Could not claim email-only seats for student ${userId}: ${(err as Error)?.message || err}`,
      );
    }
  }

  async getDashboard(userId: string) {
    await this.claimUnlinkedSeatsForStudent(userId);
    /** Matches legacy dashboard stat: enrolled / in-flight, excluding raw application `pending`. */
    const activeCourseStatStatuses = [
      'approved',
      'verified',
      'paid',
      'pending_ciel_approval',
      'pending_faculty_approval',
      'accepted',
    ] as const;

    /** Broader list so the student still sees pipeline + payment-pending rows in activeProjects. */
    const participationDashboardStatuses = [
      ...activeCourseStatStatuses,
      'pending',
      'pending_payment_approval',
    ] as const;

    const pendingParticipationStatuses = [
      'pending',
      'pending_payment_approval',
      'pending_ciel_approval',
      'pending_faculty_approval',
    ] as const;

    const workingParticipationStatuses = [
      'approved',
      'verified',
      'paid',
      'accepted',
    ] as const;

    const reportUnderReviewStatuses = [
      'submitted',
      'partner_verified',
      'payment_under_review',
      'payment_pending',
    ] as const;

    const teamCountStatuses = [
      'pending',
      'pending_payment_approval',
      'paid',
      'pending_ciel_approval',
      'pending_faculty_approval',
      'approved',
      'finalized',
      'verified',
      'accepted',
    ] as const;

    const [
      verifiedTimesheets,
      activeCourses,
      activeProjectsCount,
      pendingApprovalsCount,
      activeApplications,
      studentUser,
      studentReports,
    ] = await Promise.all([
      this.timesheetsRepository.find({
        where: { studentId: userId, status: 'verified' },
        relations: ['opportunity'],
      }),
      this.participantRepository.count({
        where: { studentId: userId, status: In([...activeCourseStatStatuses]) },
      }),
      this.participantRepository.count({
        where: {
          studentId: userId,
          status: In([...workingParticipationStatuses]),
        },
      }),
      this.participantRepository.count({
        where: {
          studentId: userId,
          status: In([...pendingParticipationStatuses]),
        },
      }),
      this.participantRepository.find({
        where: {
          studentId: userId,
          status: In([...participationDashboardStatuses]),
        },
        relations: ['project', 'project.organization'],
        order: { updatedAt: 'DESC' },
        take: 50,
      }),
      this.usersRepository.findOne({
        where: { id: userId },
        relations: ['organization'],
      }),
      this.studentReportsService.getMergedReportsForParticipant(userId),
    ]);

    // Team seats OTP-registered by email may lack studentId until the teammate opens the app.
    // Claim + merge so "Teach to Transform" style team projects appear on My Reports.
    const emailNorm = (studentUser?.email || '').trim().toLowerCase();
    if (
      emailNorm &&
      typeof this.participantRepository.createQueryBuilder === 'function'
    ) {
      const byEmail = await this.participantRepository
        .createQueryBuilder('p')
        .leftJoinAndSelect('p.project', 'project')
        .leftJoinAndSelect('project.organization', 'organization')
        .where("LOWER(TRIM(COALESCE(p.email, ''))) = :emailNorm", { emailNorm })
        .andWhere('p.status IN (:...statuses)', {
          statuses: [...participationDashboardStatuses],
        })
        .orderBy('p.updatedAt', 'DESC')
        .take(50)
        .getMany();
      const seen = new Set(activeApplications.map((p) => p.id));
      for (const row of byEmail) {
        if (row.studentId && row.studentId !== userId) {
          continue;
        }
        if (!row.studentId) {
          row.studentId = userId;
          await this.participantRepository.save(row);
        }
        if (!seen.has(row.id)) {
          seen.add(row.id);
          activeApplications.push(row);
        }
      }
    }

    const hoursVolunteered = verifiedTimesheets.reduce(
      (sum, t) => sum + this.safeDashboardNumber(t.hours),
      0,
    );
    const completedOppIds = verifiedTimesheets
      .map((t) => t.opportunityId)
      .filter((id): id is string => !!id);
    const projectsCompleted = new Set(completedOppIds).size;
    const impactPoints = Math.round(hoursVolunteered * 10);

    const reportsUnderReviewCount = studentReports.filter((r) =>
      (reportUnderReviewStatuses as readonly string[]).includes(r.status),
    ).length;

    const projectIdsForTeams = [
      ...new Set(activeApplications.map((a) => a.projectId)),
    ];
    const teamSizeByKey = new Map<string, number>();
    if (projectIdsForTeams.length > 0) {
      const teamRows = await this.participantRepository.find({
        where: {
          projectId: In(projectIdsForTeams),
          status: In([...teamCountStatuses]),
        },
        select: [
          'id',
          'projectId',
          'teamId',
          'applicationId',
          'participationMode',
        ],
      });
      for (const row of teamRows) {
        const key = `${row.projectId}|${this.participationTeamBucketKey(row)}`;
        teamSizeByKey.set(key, (teamSizeByKey.get(key) || 0) + 1);
      }
    }

    let student_analytics: {
      profile_completion_percent: number;
      completed_required_fields: number;
      total_required_fields: number;
      verified: boolean;
    };
    if (studentUser) {
      const c = this.computeStudentProfileCompletion(studentUser);
      student_analytics = {
        profile_completion_percent: c.profile_completion_percent,
        completed_required_fields: c.completed_required_fields,
        total_required_fields: c.total_required_fields,
        verified:
          studentUser.profile_verified === true &&
          studentUser.identity_verified === true,
      };
    } else {
      student_analytics = {
        profile_completion_percent: 0,
        completed_required_fields: 0,
        total_required_fields: 0,
        verified: false,
      };
    }

    const reportByProjectId = new Map<string, StudentReport>();
    for (const r of studentReports) {
      const key = this.reportProjectKey(r);
      if (key && !reportByProjectId.has(key)) {
        reportByProjectId.set(key, r);
      }
    }

    const activeProjects = activeApplications.map((app) => {
      const required = this.resolveRequiredHoursPerStudent(app.project);
      const hoursDone = verifiedTimesheets
        .filter((t) => t.opportunityId === app.projectId)
        .reduce((sum, t) => sum + this.safeDashboardNumber(t.hours), 0);

      let progress = 0;
      if (required > 0) {
        progress = Math.min(100, Math.round((hoursDone / required) * 100));
      }

      const sdgId = (
        app.project?.sdg_info as OpportunitySdgInfoJson | null | undefined
      )?.sdg_id;
      const category =
        sdgId !== undefined &&
        sdgId !== null &&
        coerceToString(sdgId).length > 0
          ? coerceToString(sdgId)
          : 'General';

      const rep = reportByProjectId.get(String(app.projectId));
      const reportStatus = rep
        ? this.dashboardPublicReportStatus(
            rep.status,
            rep.partner_status,
            rep.opportunity,
          )
        : null;

      const teamSize =
        teamSizeByKey.get(
          `${app.projectId}|${this.participationTeamBucketKey(app)}`,
        ) ?? 1;

      return {
        id: String(app.projectId),
        title: app.project?.title || 'Project',
        category,
        assignedAt: app.createdAt.toISOString(),
        status: this.participationToDashboardStatus(app.status),
        progress,
        required_hours_per_student: required,
        participation_type: app.participationMode || 'individual',
        academic_integration_type: app.academicIntegrationType ?? null,
        team_size: teamSize,
        ...(reportStatus ? { report_status: reportStatus } : {}),
      };
    });

    const deadLinesRaw = activeApplications
      .filter((app) => timelineOf(app.project)?.end_date)
      .map((app) => ({
        id: String(app.projectId),
        title: `${app.project?.title || 'Project'} deadline`,
        date: new Date(timelineOf(app.project)!.end_date as string | Date),
        type: 'default',
      }))
      .sort((a, b) => a.date.getTime() - b.date.getTime())
      .slice(0, 12);

    const deadlines = deadLinesRaw.map((d) => {
      const now = new Date();
      const diffDays = Math.ceil(
        (d.date.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
      );
      let type = 'default';
      if (diffDays <= 3) type = 'urgent';
      else if (diffDays <= 7) type = 'warning';

      return {
        id: d.id,
        title: d.title,
        date: d.date.toISOString(),
        type,
      };
    });

    const pendingSampleRows = activeApplications
      .filter((app) =>
        (pendingParticipationStatuses as readonly string[]).includes(
          app.status,
        ),
      )
      .slice(0, 3);

    const pendingApprovalsSample = pendingSampleRows.map((app) => ({
      id: String(app.projectId),
      title: app.project?.title || 'Project',
      hint: this.participationToDashboardStatus(app.status),
    }));

    const reportsUnderReviewList = studentReports.filter((r) =>
      (reportUnderReviewStatuses as readonly string[]).includes(r.status),
    );
    const reportsUnderReviewSample = reportsUnderReviewList
      .slice(0, 3)
      .map((r) => ({
        id: String(r.opportunityId || r.project_id || r.id),
        title: r.opportunity?.title || 'Report',
        hint: 'Under review',
      }));

    const latestPaidOrVerified = studentReports.find((r) =>
      ['paid', 'verified'].includes(r.status),
    );
    const completedSample =
      latestPaidOrVerified &&
      (latestPaidOrVerified.opportunityId || latestPaidOrVerified.project_id)
        ? {
            id: String(
              latestPaidOrVerified.opportunityId ||
                latestPaidOrVerified.project_id,
            ),
            title: latestPaidOrVerified.opportunity?.title || 'Project',
          }
        : undefined;

    const draftReport = studentReports.find(
      (r) => r.status === 'draft' || r.status === 'continue',
    );
    const continueProjectId =
      draftReport?.opportunityId || draftReport?.project_id;

    const paymentDueReport = studentReports.find((r) => {
      if (!isPrivateCandidateOpportunity(r.opportunity)) return false;
      const st = String(r.status || '').toLowerCase();
      return (
        st === 'payment_pending' ||
        st === 'pending_payment' ||
        st === 'submitted' ||
        st === 'payment_under_review'
      );
    });
    const paymentDueProjectId = paymentDueReport
      ? this.reportProjectKey(paymentDueReport)
      : null;

    const resultsReport = studentReports.find((r) =>
      ['verified', 'paid'].includes(r.status),
    );
    const resultsProjectId = resultsReport
      ? this.reportProjectKey(resultsReport)
      : null;

    const quickActions = {
      continueReport:
        draftReport && continueProjectId
          ? {
              projectId: String(continueProjectId),
              title: draftReport.opportunity?.title || 'Continue report',
              subtitle: 'Pick up where you left off',
            }
          : null,
      viewPayment:
        paymentDueReport && paymentDueProjectId
          ? {
              projectId: paymentDueProjectId,
              title: paymentDueReport.opportunity?.title || 'Project',
              subtitle: 'Fee or payment proof required',
            }
          : null,
      viewReportResults:
        resultsReport && resultsProjectId
          ? {
              projectId: resultsProjectId,
              title: resultsReport.opportunity?.title || 'Project',
            }
          : null,
    };

    const urgentDeadlineNotifs = deadlines
      .filter((d) => d.type === 'urgent')
      .map((d) => ({
        id: `deadline-${d.id}`,
        title: 'Deadline approaching',
        detail: d.title,
        tone: 'urgent' as const,
        category: 'deadline' as const,
      }));

    const pendingNotifs = pendingSampleRows.map((app) => ({
      id: `pending-${app.projectId}`,
      title: app.project?.title || 'Project',
      detail: 'Awaiting approval to start or proceed.',
      tone: 'warning' as const,
      category: 'approval' as const,
    }));

    const underReviewNotifs = reportsUnderReviewList.slice(0, 5).map((r) => {
      const paymentish =
        isPrivateCandidateOpportunity(r.opportunity) &&
        (r.status === 'payment_under_review' || r.status === 'payment_pending');
      let detail = 'Submitted — review in progress.';
      if (
        isPrivateCandidateOpportunity(r.opportunity) &&
        r.status === 'payment_under_review'
      ) {
        detail = 'Payment proof is under review.';
      } else if (
        isPrivateCandidateOpportunity(r.opportunity) &&
        r.status === 'payment_pending'
      ) {
        detail = 'Payment or fee slip is required.';
      }
      return {
        id: `report-${r.id}`,
        title: r.opportunity?.title || 'Report',
        detail,
        tone: 'neutral' as const,
        category: paymentish ? ('payment' as const) : ('report' as const),
      };
    });

    const notificationsPreview = {
      active: urgentDeadlineNotifs,
      pending: pendingNotifs,
      underReview: underReviewNotifs,
    };

    const pendingPaymentByProject = new Map<string, StudentReport>();
    for (const r of studentReports) {
      if (!isPrivateCandidateOpportunity(r.opportunity)) continue;
      if (!['partner_verified', 'payment_pending'].includes(r.status)) continue;
      const key = this.reportProjectKey(r);
      if (key && !pendingPaymentByProject.has(key)) {
        pendingPaymentByProject.set(key, r);
      }
    }
    const paymentUnderReviewByProject = new Map<string, StudentReport>();
    for (const r of studentReports) {
      if (r.status !== 'payment_under_review') continue;
      const key = this.reportProjectKey(r);
      if (key && !paymentUnderReviewByProject.has(key)) {
        paymentUnderReviewByProject.set(key, r);
      }
    }

    const pendingPaymentsSample = Array.from(pendingPaymentByProject.values())
      .slice(0, 2)
      .map((r) => ({
        id: String(r.opportunityId || r.project_id || r.id),
        title: r.opportunity?.title || 'Project',
        hint: 'Payment required',
      }));

    const overview = {
      activeProjectsCount: activeProjectsCount,
      pendingApprovalsCount: pendingApprovalsCount,
      reportsUnderReviewCount: reportsUnderReviewCount,
      totalVerifiedHours: this.safeDashboardNumber(hoursVolunteered),
      completedCount: projectsCompleted,
      pendingApprovalsSample,
      reportsUnderReviewSample,
      hoursActivityBars: this.buildHoursActivityBars(verifiedTimesheets),
      completedActivityBars: this.buildCompletedActivityBars(studentReports),
      ...(completedSample ? { completedSample } : {}),
      impactHistoryBadgeCount: studentReports.filter(
        (r) => r.status !== 'draft',
      ).length,
      pendingPaymentsCount: pendingPaymentByProject.size,
      paymentsUnderReviewCount: paymentUnderReviewByProject.size,
      ...(pendingPaymentsSample.length ? { pendingPaymentsSample } : {}),
    };

    const teamMemberApps = activeApplications.filter(
      (app) =>
        app.participationMode === 'team' &&
        app.isTeamLead !== true &&
        (workingParticipationStatuses as readonly string[]).includes(
          app.status,
        ),
    );
    const teamMemberTasksCount = teamMemberApps.length;
    const teamMemberTasks = teamMemberApps.map((app) => ({
      project_id: String(app.projectId),
      title: app.project?.title || 'Project',
      team_display_name: app.teamDisplayName ?? null,
      href: `/dashboard/student/projects/${app.projectId}/participation`,
    }));

    const pendingSummary = {
      total:
        pendingApprovalsCount +
        reportsUnderReviewCount +
        pendingPaymentByProject.size +
        urgentDeadlineNotifs.length +
        teamMemberTasksCount,
      items: [
        {
          key: 'student_pending_approvals',
          title: 'Pending approvals',
          count: pendingApprovalsCount,
          href: '/dashboard/student/paths/community-service?view=create&filter=review',
          tone: 'warning',
          description: 'Applications or projects waiting for approval.',
        },
        {
          key: 'student_reports_under_review',
          title: 'Reports under review',
          count: reportsUnderReviewCount,
          href: '/dashboard/student/paths/community-service?view=workspace&filter=review',
          tone: 'neutral',
          description: 'Submitted reports currently being checked.',
        },
        {
          key: 'student_pending_payments',
          title: 'Payment required',
          count: pendingPaymentByProject.size,
          href: '/dashboard/student/payments',
          tone: 'urgent',
          description: 'Projects where fee or payment proof is still needed.',
        },
        {
          key: 'student_deadlines',
          title: 'Urgent deadlines',
          count: urgentDeadlineNotifs.length,
          href: '/dashboard/student/paths/community-service?view=workspace',
          tone: 'urgent',
          description: 'Upcoming deadlines that need attention.',
        },
        ...(teamMemberTasksCount > 0
          ? [
              {
                key: 'student_team_member_tasks',
                title: 'Team attendance',
                count: teamMemberTasksCount,
                href: '/dashboard/student/engagement',
                tone: 'warning' as const,
                description:
                  'You were added as a team member — log attendance on your member portal.',
              },
            ]
          : []),
      ],
    };

    return {
      success: true,
      data: {
        stats: {
          activeCourses: this.safeDashboardNumber(activeCourses),
          impactPoints: this.safeDashboardNumber(impactPoints),
          projectsCompleted: this.safeDashboardNumber(projectsCompleted),
          hoursVolunteered: this.safeDashboardNumber(hoursVolunteered),
        },
        activeProjects,
        deadlines,
        overview,
        quickActions,
        notificationsPreview,
        pendingSummary,
        team_member_tasks: teamMemberTasks,
        student_analytics,
      },
    };
  }

  async getOpportunities(query: StudentOpportunitiesQuery, userId?: string) {
    const { sdg, location, type, status, page = 1, limit = 10 } = query;
    const pageNumber = Math.max(1, Number(page) || 1);
    const limitNumber = Math.max(1, Number(limit) || 10);
    const skip = (pageNumber - 1) * limitNumber;
    const requestedStatus = this.normalize(status);

    let dbStatuses: string[];
    let requireAdminApproval = false;
    /** Matches `OpportunitiesService.getPublicOpportunities`: CIEL-approved live workflow rows can still use legacy status (e.g. `pending_execution`). */
    let useDefaultLiveBrowseOr = false;

    if (
      !requestedStatus ||
      ['approved', 'active', 'live'].includes(requestedStatus)
    ) {
      dbStatuses = this.liveOpportunityStatuses;
      requireAdminApproval = true;
      useDefaultLiveBrowseOr = true;
    } else if (['open', 'recruiting'].includes(requestedStatus)) {
      dbStatuses = [requestedStatus];
      requireAdminApproval = true;
    } else if (requestedStatus === 'completed') {
      dbStatuses = ['completed'];
    } else if (requestedStatus === 'closed') {
      dbStatuses = ['closed'];
    } else {
      dbStatuses = [requestedStatus];
      requireAdminApproval =
        this.liveOpportunityStatuses.includes(requestedStatus);
    }

    let opportunities: Opportunity[];
    if (useDefaultLiveBrowseOr && requireAdminApproval) {
      opportunities = await this.opportunitiesRepository.find({
        where: [
          { status: In(dbStatuses), admin_approved: true },
          { workflowStage: WORKFLOW_STAGE.LIVE, admin_approved: true },
        ],
        relations: ['organization'],
        order: { createdAt: 'DESC' },
      });
    } else {
      const whereClause: {
        status: ReturnType<typeof In>;
        admin_approved?: boolean;
      } = {
        status: In(dbStatuses),
      };
      if (requireAdminApproval) {
        whereClause.admin_approved = true;
      }
      opportunities = await this.opportunitiesRepository.find({
        where: whereClause,
        relations: ['organization'],
        order: { createdAt: 'DESC' },
      });
    }

    const participationByOpp = new Map<string, Participation>();
    const studentContextId = query?.student_id || query?.studentId || userId;

    if (studentContextId && opportunities.length > 0) {
      const opportunityIds = opportunities.map((o) => o.id);
      const applications = await this.participantRepository.find({
        where: {
          studentId: studentContextId,
          projectId: In(opportunityIds),
        },
      });

      applications.forEach((app) => {
        participationByOpp.set(app.projectId, app);
      });

      await this.opportunityApplicationsService.mapCurrentApplicationsForOpportunities(
        studentContextId,
        opportunityIds,
        new Map(opportunities.map((o) => [o.id, o])),
      );
    }

    const normalizedLocation = this.normalize(location);
    const normalizedType = this.normalize(type);
    const normalizedSdg = this.normalize(sdg);

    // Participation scope is enforced in applyToOpportunity, not on the browse list.
    // The query above is already CIEL-approved + live. Student-created rows stay in that
    // list once approved so browse matches the public homepage.
    const filtered = opportunities.filter((opportunity) => {
      if (opportunity.admin_hidden === true) return false;
      const matchesSdg =
        !normalizedSdg ||
        this.normalize(opportunity.sdg) === normalizedSdg ||
        this.normalize(
          (opportunity.sdg_info as OpportunitySdgInfoJson | null | undefined)
            ?.sdg_id,
        ) === normalizedSdg;
      const matchesLocation =
        !normalizedLocation ||
        this.normalize(
          (opportunity.location as OpportunityLocationJson | null | undefined)
            ?.city,
        ) === normalizedLocation;
      const matchesType =
        !normalizedType ||
        (Array.isArray(opportunity.types) &&
          opportunity.types.some(
            (entry) => this.normalize(entry) === normalizedType,
          ));

      return matchesSdg && matchesLocation && matchesType;
    });

    const total = filtered.length;
    const paginated = filtered.slice(skip, skip + limitNumber);
    const applyState = await this.loadApplyMaintenanceState();

    return {
      success: true,
      apply_maintenance: this.applyMaintenancePayload(applyState),
      path_counts: countBrowsePaths(filtered),
      data: await Promise.all(
        paginated.map(async (o) => {
          const part = participationByOpp.get(o.id);
          const overlay =
            await this.opportunityApplicationsService.resolveStudentJoinOverlay(
              // `userId` is optional here; the overlay helper has always received this
              // possibly-undefined value (its signature just does not say so).
              studentContextId as string,
              o,
              part ?? null,
            );
          const occupiedSeats = await this.getOccupiedSeats(o.id);
          const volunteersRequired = timelineOf(o)?.volunteers_required || 0;
          const remainingSeats = Math.max(
            0,
            volunteersRequired - occupiedSeats,
          );
          const applicationStatus = overlay.applicationStatus;
          const hasApplied = overlay.hasApplied;
          const app = overlay.app;
          // Faculty-created opportunities have no Organization row (only University/NGO/Corporate
          // get one at signup), so `o.organization` is always null for them here — this endpoint
          // previously showed "Unknown" as the owner for every faculty-created listing, even
          // though the same fallback (faculty's institution/university/name) already exists and
          // is used by OpportunitiesService's own browse/detail endpoints.
          const organizationName =
            o.organization?.name ||
            (!o.organizationId
              ? (
                  await this.opportunitiesService.getFacultyOrgFallback(
                    o.facultyId,
                  )
                )?.name
              : null) ||
            'Unknown';

          return {
            ...o,
            organization: organizationName,
            organization_name: organizationName,
            volunteersNeeded: volunteersRequired,
            remaining_seats: remainingSeats,
            description:
              (o.objectives as OpportunityObjectivesJson | null | undefined)
                ?.description || 'No description',
            application_status: applicationStatus,
            application_stage: app
              ? this.opportunityApplicationsService.applicationStage(
                  app.internalStatus,
                )
              : null,
            /** Authoritative join-pipeline row; prefer over `application_stage` for UI labels. */
            application_internal_status: app?.internalStatus ?? null,
            has_applied: hasApplied,
            hasApplied,
            payment_status: part ? part.paymentStatus : null,
            payment_proof_url: part ? part.paymentProofUrl : null,
            status: this.getApiOpportunityStatus(o),
            ...this.getWorkflowResponseFields(o),
            ...this.applyGateFields(o, applyState),
            ...buildStudentBrowseListingFields(o, {
              remaining_seats: remainingSeats,
              organization_name: organizationName,
            }),
            created_by_role: classifyBrowseCreator(o),
            team_mode: o.team_mode ?? null,
            teamMembers: [], // We no longer fetch team members in a list view for performance, or we can fetch them if needed.
          };
        }),
      ),
      pagination: {
        total,
        page: pageNumber,
        limit: limitNumber,
      },
    };
  }

  async getOpportunityById(id: string, userId?: string) {
    const opportunity = await this.opportunitiesRepository.findOne({
      where: [
        { id, status: In(this.liveOpportunityStatuses), admin_approved: true },
        { id, workflowStage: WORKFLOW_STAGE.LIVE, admin_approved: true },
      ],
      relations: ['organization'],
    });

    if (!opportunity) {
      throw new NotFoundException('Opportunity not found');
    }

    let applicationStatus: string | null = null;
    let paymentStatus: string | null = null;
    let paymentProofUrl: string | null = null;
    let hasApplied = false;
    let applicationStage: 'faculty' | 'partner' | 'admin' | null = null;
    let applicationInternalStatus: string | null = null;

    if (userId) {
      const part = await this.participantRepository.findOne({
        where: {
          studentId: userId,
          projectId: id,
        },
      });
      const overlay =
        await this.opportunityApplicationsService.resolveStudentJoinOverlay(
          userId,
          opportunity,
          part,
        );
      applicationStatus = overlay.applicationStatus;
      applicationStage = overlay.applicationStage;
      applicationInternalStatus = overlay.applicationInternalStatus;
      hasApplied = overlay.hasApplied;
      paymentStatus = part?.paymentStatus ?? null;
      paymentProofUrl = part?.paymentProofUrl ?? null;
    }

    if (opportunity.admin_hidden === true && !hasApplied) {
      throw new NotFoundException('Opportunity not found');
    }

    const occupiedSeats = await this.getOccupiedSeats(id);
    const volunteersRequired =
      timelineOf(opportunity)?.volunteers_required || 0;
    const applyState = await this.loadApplyMaintenanceState();
    // A partner / NGO listing shows the organisation's own email + WhatsApp to signed-in students
    // (the browse-response filter keeps only this block; every other contact field stays stripped).
    const partnerContact = userId
      ? await this.partnerContactForBrowse(opportunity)
      : null;

    return {
      success: true,
      apply_maintenance: this.applyMaintenancePayload(applyState),
      data: {
        ...opportunity,
        partner_contact: partnerContact,
        application_status: applicationStatus,
        application_stage: applicationStage,
        application_internal_status: applicationInternalStatus,
        payment_status: paymentStatus,
        payment_proof_url: paymentProofUrl,
        has_applied: hasApplied,
        hasApplied: hasApplied,
        remaining_seats: Math.max(0, volunteersRequired - occupiedSeats),
        volunteersNeeded: volunteersRequired,
        status: this.getApiOpportunityStatus(opportunity),
        ...this.getWorkflowResponseFields(opportunity),
        ...this.applyGateFields(opportunity, applyState),
        detail_view: buildOpportunityDetailView(opportunity),
      },
    };
  }

  /** Creating organisation's contact for a partner-created listing, else null. Never throws. */
  private async partnerContactForBrowse(opportunity: Opportunity) {
    if (!isPartnerCreatedOpportunity(opportunity)) return null;
    try {
      const creator = opportunity.creatorId
        ? await this.usersRepository.findOne({
            where: { id: opportunity.creatorId },
            select: ['id', 'email', 'phone', 'role'],
          })
        : null;
      return resolvePartnerContact(opportunity, creator);
    } catch {
      return null;
    }
  }

  async getRecommendedOpportunities() {
    // Simple implementation - can be enhanced with ML
    const opportunities = await this.opportunitiesRepository.find({
      where: [
        { status: In(this.liveOpportunityStatuses), admin_approved: true },
        { workflowStage: WORKFLOW_STAGE.LIVE, admin_approved: true },
      ],
      relations: ['organization'],
      take: 5,
      order: { createdAt: 'DESC' },
    });

    return {
      success: true,
      data: opportunities.filter((o) => o.admin_hidden !== true),
    };
  }

  async getStudentProjects(studentId: string) {
    await this.claimUnlinkedSeatsForStudent(studentId);
    const applications = await this.participantRepository.find({
      where: { studentId },
      relations: ['project', 'project.organization'],
      order: { createdAt: 'DESC' },
    });

    const pipelineApps =
      await this.opportunityApplicationsService.findNonWithdrawnApplicationsForStudent(
        studentId,
      );
    const latestAppByOpp = new Map<string, (typeof pipelineApps)[0]>();
    for (const row of pipelineApps) {
      if (!latestAppByOpp.has(row.opportunityId)) {
        latestAppByOpp.set(row.opportunityId, row);
      }
    }

    const appliedIds = new Set(applications.map((a) => a.projectId));

    const createdOpportunities = await this.opportunitiesRepository.find({
      where: { creatorId: studentId },
      relations: ['organization'],
      order: { createdAt: 'DESC' },
    });

    const ownNotApplied = createdOpportunities.filter(
      (o) => !appliedIds.has(o.id),
    );

    const fromCreator = ownNotApplied.map((opp) =>
      this.opportunityWorkflow.toStudentProjectCard(opp, { teamMembers: [] }),
    );

    const studentReports =
      await this.studentReportsService.getMergedReportsForParticipant(
        studentId,
      );
    const reportByProjectId = new Map<string, StudentReport>();
    for (const r of studentReports) {
      const key = String(r.opportunityId || r.project_id || '');
      if (key && !reportByProjectId.has(key)) {
        reportByProjectId.set(key, r);
      }
    }

    const fromParticipants = await Promise.all(
      applications.map(async (app) => {
        const roster = await this.participationRowsForStudentProjectTeam(app);
        const teamMembers = roster.map((m) => ({
          name: m.fullName,
          role: m.isTeamLead ? 'Leader' : 'Member',
          cnic: m.cnicLast4 ? `••••${m.cnicLast4}` : '',
          email: m.email,
          mobile: m.mobile,
          university: m.universityName,
          is_verified: Boolean(m.emailVerified),
        }));

        const base = this.opportunityWorkflow.toStudentProjectCard(
          app.project,
          { teamMembers },
        );
        const participationStatus =
          app.status === 'approved' || app.status === 'verified'
            ? 'active'
            : app.status;

        const overlay =
          await this.opportunityApplicationsService.resolveStudentJoinOverlay(
            studentId,
            app.project,
            app,
          );

        const rep = reportByProjectId.get(String(app.projectId));
        const approverType = resolveEffectiveAttendanceApproverType(
          app.attendanceApproverType,
          app.project,
        );
        const guideRole =
          app.isTeamLead === true
            ? ('team_lead' as const)
            : app.participationMode === 'team'
              ? ('team_member' as const)
              : ('individual_owner' as const);
        const phase = resolveParticipationPhase({
          guideRole,
          participationMode: app.participationMode,
          isTeamLead: app.isTeamLead === true,
          emailVerified: app.emailVerified,
          attendanceVerificationPending:
            app.attendanceVerificationRequested === true &&
            !app.adminAttendanceEditable,
          approverType,
          reportStatus: rep?.status ?? null,
        });

        return {
          ...base,
          status: participationStatus,
          organization: app.project.organization?.name || 'Unknown',
          payment_status: app.paymentStatus,
          payment_proof_url: app.paymentProofUrl,
          application_status: overlay.applicationStatus,
          application_stage: overlay.applicationStage,
          application_internal_status: overlay.applicationInternalStatus,
          has_applied: overlay.hasApplied,
          hasApplied: overlay.hasApplied,
          is_team_lead: app.isTeamLead === true,
          participation_mode: app.participationMode,
          team_display_name: app.teamDisplayName,
          is_team_member:
            enrollmentLooksLikeTeam(app) && app.isTeamLead !== true,
          participation_phase: phase,
          participation_phase_label: participationPhaseLabel(phase),
        };
      }),
    );

    const participantOppIds = new Set(applications.map((p) => p.projectId));

    const fromPipelineOnly: Record<string, unknown>[] = [];
    for (const oa of latestAppByOpp.values()) {
      if (participantOppIds.has(oa.opportunityId)) continue;
      if (!oa.opportunity) continue;
      const overlay =
        await this.opportunityApplicationsService.resolveStudentJoinOverlay(
          studentId,
          oa.opportunity,
          null,
        );
      const base = this.opportunityWorkflow.toStudentProjectCard(
        oa.opportunity,
        { teamMembers: [] },
      );
      fromPipelineOnly.push({
        ...base,
        status: overlay.applicationStatus ?? base.status,
        organization: oa.opportunity.organization?.name || 'Unknown',
        application_status: overlay.applicationStatus,
        application_stage: overlay.applicationStage,
        application_internal_status: overlay.applicationInternalStatus,
        has_applied: overlay.hasApplied,
        hasApplied: overlay.hasApplied,
      });
    }

    return {
      success: true,
      data: [...fromCreator, ...fromParticipants, ...fromPipelineOnly],
    };
  }

  /** 404 unless the viewer may open this opportunity (same rule as `POST /opportunities/detail`). */
  async assertOpportunityVisibleToViewer(
    opportunityId: string,
    viewer: OpportunityDetailViewer,
  ): Promise<void> {
    const opportunity = await this.opportunitiesRepository.findOne({
      where: { id: opportunityId },
    });
    if (!opportunity) throw new NotFoundException('Opportunity not found');
    await this.opportunitiesService.assertViewerMayOpenOpportunity(
      opportunity,
      viewer,
    );
  }

  async getProjectById(
    opportunityId: string,
    studentUserId?: string,
    viewer?: OpportunityDetailViewer,
  ) {
    if (studentUserId) {
      // The report gate below is keyed on the viewer's seat; claim an email-only seat first.
      await this.claimUnlinkedSeatsForStudent(studentUserId);
    }
    const opportunity = await this.opportunitiesRepository.findOne({
      where: { id: opportunityId },
      relations: ['organization'],
    });

    if (!opportunity) {
      throw new NotFoundException(`Project with ID ${opportunityId} not found`);
    }

    // Same visibility rule as `POST /opportunities/detail`: someone else's draft / pending /
    // rejected record (or any non-public row the caller is not tied to) is a 404, not a read.
    const { privileged } =
      await this.opportunitiesService.assertViewerMayOpenOpportunity(
        opportunity,
        viewer ?? { id: studentUserId },
      );

    let statusForReport = (opportunity.status || '').toLowerCase();
    let applicationStatus: string | null = null;
    let applicationStage: 'faculty' | 'partner' | 'admin' | null = null;
    let applicationInternalStatus: string | null = null;
    let hasApplied = false;
    let participationType: string = 'individual';
    let teamSize = 1;
    const isStudentOwner = Boolean(
      studentUserId && opportunity.creatorId === studentUserId,
    );

    if (studentUserId) {
      const part = await findPreferredProjectEnrollment(
        this.participantRepository,
        studentUserId,
        opportunityId,
      );
      const overlay =
        await this.opportunityApplicationsService.resolveStudentJoinOverlay(
          studentUserId,
          opportunity,
          part,
        );
      applicationStatus = overlay.applicationStatus;
      applicationStage = overlay.applicationStage;
      applicationInternalStatus = overlay.applicationInternalStatus;
      hasApplied = overlay.hasApplied;
      participationType = enrollmentLooksLikeTeam(part)
        ? 'team'
        : part?.participationMode || participationType;

      const partStatus = (part?.status || '').toLowerCase();
      const enrolledSeat = [
        'approved',
        'verified',
        'accepted',
        'finalized',
      ].includes(partStatus);
      if (
        enrolledSeat &&
        ['pending_approval', 'pending', 'applied'].includes(
          String(applicationStatus || '').toLowerCase(),
        )
      ) {
        applicationStatus = partStatus === 'verified' ? 'verified' : 'approved';
      }

      if (part) {
        if (enrollmentLooksLikeTeam(part)) {
          const teamRows =
            await this.participationRowsForStudentProjectTeam(part);
          teamSize = teamRows.length > 0 ? teamRows.length : 1;
        } else {
          teamSize = 1;
        }
      }

      // Listing status must stay API-aligned (`live` / `pending_verification` / …).
      // Never overwrite with participation status (`approved`/`verified`) — FE report gates
      // require status === "live" + admin_approved. Join clearance lives in application_status.
      statusForReport =
        this.getApiOpportunityStatus(opportunity) ||
        (opportunity.status || '').toLowerCase();
    } else {
      statusForReport =
        this.getApiOpportunityStatus(opportunity) || statusForReport;
    }

    const applyState = await this.loadApplyMaintenanceState();

    const payload = {
      success: true,
      apply_maintenance: this.applyMaintenancePayload(applyState),
      data: {
        id: opportunity.id,
        title: opportunity.title,
        organization: opportunity.organization?.name || 'Unknown',
        organizationId: opportunity.organizationId,
        logoUrl: opportunity.organization?.logoUrl || null,
        status: statusForReport,
        creator_id: opportunity.creatorId,
        creatorId: opportunity.creatorId,
        is_student_owner: isStudentOwner,
        isStudentOwner,
        admin_approved: opportunity.admin_approved,
        workflow_stage: opportunity.workflowStage,
        workflowStage: opportunity.workflowStage,
        is_student_created: opportunity.isStudentCreated === true,
        isStudentCreated: opportunity.isStudentCreated === true,
        faculty_approval_status: opportunity.facultyApprovalStatus ?? null,
        partner_approval_status: opportunity.partnerApprovalStatus ?? null,
        admin_approval_status: opportunity.adminApprovalStatus ?? null,
        requires_partner_approval: opportunity.requiresPartnerApproval === true,
        faculty_verified: opportunity.faculty_verified === true,
        application_status: applicationStatus,
        application_stage: applicationStage,
        application_internal_status: applicationInternalStatus,
        has_applied: hasApplied,
        hasApplied,
        mode: opportunity.mode,
        types: opportunity.types,
        participation_type: participationType,
        participationType,
        team_size: teamSize,
        teamSize,
        location: opportunity.location as unknown,
        timeline: opportunity.timeline as unknown,
        required_hours: this.resolveRequiredHoursPerStudent(opportunity) || 16,
        sdg_info: opportunity.sdg_info as unknown,
        // Supporting SDGs registered at create time: the report's mission card, Section 3 and the
        // impact package read them from this payload (without it only the primary SDG showed).
        secondary_sdgs: Array.isArray(opportunity.secondary_sdgs)
          ? (opportunity.secondary_sdgs as unknown)
          : [],
        objectives: opportunity.objectives as unknown,
        activity_details: opportunity.activity_details as unknown,
        supervision: opportunity.supervision as unknown,
        verification_method: opportunity.verification_method,
        // University scope (e.g. "BNU only") — the report / identity forms lock the university
        // picker to this so a BNU-only listing never ends up with a seat recorded at another university.
        participation_scope:
          (opportunity.participation_scope as unknown) ?? null,
        restricted_universities: opportunity.restricted_universities ?? null,
        team_mode: opportunity.team_mode ?? null,
        createdAt: opportunity.createdAt,
        updatedAt: opportunity.updatedAt,
        ...this.applyGateFields(opportunity, applyState),
      },
    };
    // Supervisor / partner contact details are for the owner, reviewers and admin only.
    return privileged ? payload : redactOpportunityContactDetails(payload);
  }

  async findSimilarStudentOpportunitiesForCreate(
    userId: string,
    title: string,
    options?: { excludeOpportunityId?: string; university?: string },
  ) {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    const university =
      options?.university?.trim() ||
      user.university?.trim() ||
      user.institution?.trim() ||
      '';

    const similar =
      await this.opportunitiesService.findSimilarStudentCreatedOpportunities(
        title,
        university,
        {
          excludeOpportunityId: options?.excludeOpportunityId,
          limit: 8,
          requestingUserId: userId,
        },
      );

    return {
      success: true,
      data: similar,
    };
  }

  recallStudentOpportunity(
    userId: string,
    opportunityId: string,
    note?: unknown,
  ) {
    return this.opportunitiesService.recallStudentOpportunity(
      userId,
      opportunityId,
      note,
    );
  }

  remindOpportunityReviewer(userId: string, opportunityId: string) {
    return this.opportunitiesService.remindOpportunityReviewer(
      userId,
      opportunityId,
    );
  }

  async createStudentOpportunity(userId: string, dto: CreateOpportunityDto) {
    // Single CIEL workflow (faculty token + stages); avoids duplicate liaison-only rows that never sync with the dashboard.
    const result = await this.opportunitiesService.createStudentOpportunity(
      userId,
      dto,
    );
    return {
      ...result,
      message: 'Opportunity submitted successfully',
    };
  }

  /** Validation-free draft save (mid-wizard "Save & continue later"), as opposed to a full submit. */
  saveStudentOpportunityDraft(
    userId: string,
    id: string | null,
    dto: Record<string, unknown>,
  ) {
    return this.opportunitiesService.saveStudentOpportunityDraft(
      userId,
      id,
      dto,
    );
  }

  async updateStudentOpportunity(
    userId: string,
    opportunityId: string,
    dto: Partial<CreateOpportunityDto>,
  ) {
    const opportunity = await this.opportunitiesRepository.findOne({
      where: { id: opportunityId },
    });

    if (!opportunity) {
      throw new NotFoundException('Opportunity not found');
    }

    if (opportunity.creatorId !== userId) {
      throw new ForbiddenException(
        'You do not have access to this opportunity',
      );
    }

    if (
      opportunity.admin_approved ||
      this.isLiveOpportunityStatus(opportunity.status)
    ) {
      throw new BadRequestException('Approved opportunities cannot be updated');
    }

    if (opportunity.workflowStage === WORKFLOW_STAGE.REJECTED) {
      throw new BadRequestException(
        'This opportunity was permanently rejected and cannot be edited. Submit a new opportunity if needed.',
      );
    }

    // Same "returned for revision" rule as the generic edit route (OpportunitiesService.update):
    // a row whose status or a reviewer line says revision is resubmitted even when its
    // workflowStage was left on another value, otherwise the student's save never reaches any
    // reviewer's queue again.
    const returnedForRevision =
      opportunity.workflowStage === WORKFLOW_STAGE.REVISION ||
      (opportunity.workflowStage !== WORKFLOW_STAGE.LIVE &&
        (String(opportunity.status || '').toLowerCase() === 'revision' ||
          opportunity.facultyApprovalStatus ===
            LINE_STATUS.REVISION_REQUESTED ||
          opportunity.partnerApprovalStatus ===
            LINE_STATUS.REVISION_REQUESTED ||
          opportunity.adminApprovalStatus === LINE_STATUS.REVISION_REQUESTED));
    const resubmitSnapshot =
      opportunity.isStudentCreated && returnedForRevision
        ? this.opportunitiesService.snapshotStudentOpportunityResubmit(
            opportunity,
          )
        : null;
    // Edited while a reviewer still holds it (no Recall first): approvals already given cover the
    // version that was approved, so an edit that changes the reviewers or what they approved is
    // resubmitted below; anything else is saved in place.
    const underReviewSnapshot =
      !resubmitSnapshot &&
      this.opportunitiesService.isStudentOpportunityUnderReview(opportunity)
        ? this.opportunitiesService.snapshotStudentOpportunityResubmit(
            opportunity,
          )
        : null;

    purifyStudentOpportunityContent(dto);
    applyCanonicalPrivateCandidatePhone(dto, {
      required: isPrivateCandidateDto(dto),
    });
    const previousTeamMode = opportunity.team_mode;

    const patchableFields: (keyof CreateOpportunityDto)[] = [
      'title',
      'types',
      'mode',
      'student_contact',
      'location',
      'timeline',
      'sdg_info',
      'secondary_sdgs',
      'objectives',
      'activity_details',
      'supervision',
      'verification_method',
      'visibility',
      'restricted_universities',
      'executing_context',
      'safety_declaration',
      'submission_confirmations',
      'participation_scope',
      'executing_organization',
      'partner_organization',
      'safety_supervision_declaration',
      'visibility_and_academic_linkage',
      'external_partner_collaboration',
      'academic_linkage',
      'team_mode',
    ];

    const patch: Partial<Opportunity> = {};
    const dtoRecord = dto as Record<string, unknown>;
    const patchRecord = patch as Record<string, unknown>;
    for (const field of patchableFields) {
      const value = dtoRecord[field];
      if (value !== undefined) {
        patchRecord[field] = value;
      }
    }

    // Same rules as create: a student listing stays scoped to the student's OWN university (never
    // "open to all", never another university) and every touched key passes the create validators.
    const owner = await this.usersRepository.findOne({ where: { id: userId } });
    const ownUniversity =
      owner?.university?.trim() || owner?.institution?.trim() || '';
    const executingCtx = (patch.executing_context ??
      opportunity.executing_context) as { student_pathway?: string } | null;
    const isPrivatePath = executingCtx?.student_pathway === 'private';
    if (!isPrivatePath && ownUniversity) {
      const scopePatch = patch.participation_scope as
        | Record<string, any>
        | undefined;
      if (scopePatch) {
        const rule = String(scopePatch.rule || '').toLowerCase();
        if (
          !['own_university_only', 'own_university_departments'].includes(rule)
        ) {
          throw new BadRequestException(
            'Students may only scope an opportunity to their own university — either all departments or specific departments.',
          );
        }
        scopePatch.creator_university_name = ownUniversity;
        scopePatch.university_names = [ownUniversity];
      }
      patch.restricted_universities = [ownUniversity];
    } else {
      delete patch.restricted_universities;
    }
    this.opportunitiesService.validateEditPatch(
      patch as unknown as Record<string, any>,
    );

    Object.assign(opportunity, patch);
    // Only re-check location.pin when this edit actually touches mode/location — a pre-fix legacy
    // record with no pin must still be editable for unrelated fields, not permanently stuck
    // because it predates this rule. New records are already gated at creation time.
    if (dto.mode !== undefined || dto.location !== undefined) {
      this.opportunitiesService.validateLocation(
        opportunity.mode,
        opportunity.location,
      );
    }
    if (dto.timeline !== undefined) {
      this.opportunitiesService.validateTimeline(opportunity.timeline, {
        requireDates: true,
      });
    }
    // Re-checked when either side changes: a private team must stay within 1–20 seats.
    if (dto.team_mode !== undefined || dto.timeline !== undefined) {
      opportunity.team_mode =
        await this.opportunitiesService.assertStudentTeamMode(
          opportunity.team_mode,
          opportunity.timeline,
          { requireSeats: true, previous: previousTeamMode },
        );
    }
    if (
      dto.objectives !== undefined &&
      !coerceToString(
        (opportunity.objectives as { description?: unknown } | null)
          ?.description ?? '',
      ).trim()
    ) {
      throw new BadRequestException('objectives.description is required');
    }

    if (dto.sdg_info) {
      opportunity.sdg =
        (dto.sdg_info as OpportunitySdgInfoJson).sdg_id || opportunity.sdg;
    }

    let notifyFacultyAfterResubmit = false;
    let notifyPartnerAfterResubmit = false;
    const resubmitFrom =
      resubmitSnapshot ??
      (underReviewSnapshot &&
      this.opportunitiesService.studentPendingEditNeedsResubmit(
        opportunity,
        underReviewSnapshot,
      )
        ? underReviewSnapshot
        : null);
    if (resubmitFrom) {
      const plan =
        await this.opportunitiesService.applyStudentCreatedOpportunityResubmit(
          opportunity,
          resubmitFrom,
          { reopenOnMaterialChange: true },
        );
      notifyFacultyAfterResubmit = plan.notifyFaculty;
      notifyPartnerAfterResubmit = plan.notifyPartner;
      opportunity.rejectionReason = null;
      // Each resubmission is a new version — `approvalHistory` entries are stamped with it.
      opportunity.version = (opportunity.version || 1) + 1;
    }

    const saved = await this.opportunitiesRepository.save(opportunity);

    if (notifyFacultyAfterResubmit) {
      await this.opportunitiesService.notifyFacultyForStudentOpportunityVerification(
        saved,
      );
    }
    if (notifyPartnerAfterResubmit) {
      await this.opportunitiesService.notifyPartnerForStudentOpportunityPartnerQueue(
        saved,
      );
    }

    return {
      success: true,
      data: saved,
      message: resubmitFrom
        ? 'Opportunity updated and resubmitted for review'
        : 'Opportunity updated successfully',
    };
  }

  // Applications (using Timesheets as applications)
  async getApplications(userId: string, status?: string) {
    const whereClause: FindOptionsWhere<Timesheet> = { studentId: userId };
    if (status) whereClause.status = status;

    const applications = await this.timesheetsRepository.find({
      where: whereClause,
      relations: ['opportunity', 'opportunity.organization'],
      order: { createdAt: 'DESC' },
    });

    return {
      success: true,
      data: applications.map((a) => ({
        id: a.id,
        opportunityId: a.opportunityId,
        opportunityTitle: a.opportunity?.title || 'Unknown',
        organization: a.opportunity?.organization?.name || 'Unknown',
        status: a.status,
        appliedDate: a.createdAt,
        hours: a.hours,
      })),
    };
  }

  async applyToOpportunity(userId: string, dto: ApplyOpportunityDto) {
    const opportunity = await this.opportunitiesRepository.findOne({
      where: { id: dto.opportunityId },
    });

    if (!opportunity) {
      throw new NotFoundException('Opportunity not found');
    }
    // Checked here as well as in the apply gate below, which is skipped when its settings lookup fails.
    if (isPrivateTeamOpportunity(opportunity)) {
      throw new BadRequestException(PRIVATE_TEAM_APPLY_BLOCKED_MESSAGE);
    }
    if (this.studentApplyMaintenance) {
      try {
        await this.studentApplyMaintenance.assertNewApplicationsAllowed(
          opportunity,
        );
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        // Gate lookup failed — fall through to existing live/timeline checks.
      }
    }
    if (
      !this.isLiveOpportunityStatus(opportunity.status) ||
      !opportunity.admin_approved
    ) {
      throw new BadRequestException(
        'This opportunity is not open for applications yet',
      );
    }

    const timeline = opportunity.timeline as TimelineLike | null | undefined;
    // Applications run from project start to project END. After the end date NEW applications are
    // closed (students already enrolled keep their 60-day window to finish and submit the report).
    const joinOpen = canJoinOrApply(timeline);
    if (!joinOpen) {
      const phase = resolveLifecyclePhase(timeline);
      if (phase === 'service_ended_reporting_open') {
        throw new BadRequestException(
          'This project has ended, so new applications are closed. If you are already enrolled you can still complete your report within the reporting window.',
        );
      }
      if (phase === 'applications_closed_service_active') {
        throw new BadRequestException(
          'Applications have closed for this opportunity. Service is still active for enrolled students.',
        );
      }
      if (phase === 'reporting_closed') {
        throw new BadRequestException(REPORTING_WINDOW_CLOSED_MESSAGE);
      }
      throw new BadRequestException(
        'This opportunity is not open for new applications.',
      );
    }

    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    const eligibility = this.getOpportunityEligibility(user, opportunity);
    if (!eligibility.eligible) {
      throw new ForbiddenException(eligibility.message);
    }

    if (
      await this.opportunityApplicationsService.hasOpenPipelineApplication(
        userId,
        dto.opportunityId,
      )
    ) {
      throw new BadRequestException('Already applied to this opportunity');
    }

    const latestPipelineApp =
      await this.opportunityApplicationsService.findLatestForStudentOpportunity(
        userId,
        dto.opportunityId,
      );
    const pipelineWasRejected =
      !!latestPipelineApp &&
      this.opportunityApplicationsService.isTerminalRejection(
        latestPipelineApp.internalStatus,
      );

    const existingParticipation = await this.participantRepository.findOne({
      where: {
        studentId: userId,
        projectId: dto.opportunityId,
      },
    });

    if (existingParticipation) {
      if (this.isParticipationActivelyEnrolled(existingParticipation.status)) {
        throw new BadRequestException('Already applied to this opportunity');
      }
      if (existingParticipation.status === 'rejected') {
        // OK: re-apply after participation rejection
      } else if (
        this.isParticipationPendingPipeline(existingParticipation.status)
      ) {
        if (!pipelineWasRejected) {
          throw new BadRequestException('Already applied to this opportunity');
        }
        // Stale pending participation while latest opportunity_application is terminal-rejected — allow new row
      } else {
        throw new BadRequestException('Already applied to this opportunity');
      }
    }

    const claimedEmailsOnOpenApplications =
      await this.opportunityApplicationsService.collectClaimedEmailsOnOpenApplications(
        dto.opportunityId,
      );
    const leadEmailNorm = (user.email ?? '').trim().toLowerCase();
    if (leadEmailNorm && claimedEmailsOnOpenApplications.has(leadEmailNorm)) {
      throw new BadRequestException(
        'You are already listed on another application for this opportunity (as lead or team member). Withdraw that application first if you want to change teams.',
      );
    }

    /** Must match payload reality: omitting participation_type must not bypass team checks if members are sent. */
    const isTeamApply = isTeamApplyFromParticipationAndMembers(
      dto.participation_type,
      dto.team_members,
    );

    const attendanceApproverType = opportunityHasActionablePartnerForAttendance(
      opportunity,
    )
      ? 'partner'
      : 'faculty';
    if (attendanceApproverType === 'faculty' && !dto.primary_faculty_email) {
      throw new BadRequestException(
        'Primary faculty email is required when attendance approval is routed to faculty',
      );
    }

    let teamMembersPayload = dto.team_members;
    if (
      isTeamApply &&
      Array.isArray(dto.team_members) &&
      dto.team_members.length > 0
    ) {
      const leadNorm = (user.email ?? '').trim().toLowerCase();
      const seenEmails = new Set<string>();
      const seenCnics = new Map<string, string>();
      let leadCnicFromApply = '';
      const sanitized: TeamMemberRow[] = [];
      let rowNo = 0;
      for (const member of dto.team_members as TeamMemberRow[]) {
        rowNo += 1;
        const label =
          typeof member?.name === 'string' && member.name.trim()
            ? member.name.trim()
            : `Team member ${rowNo}`;
        // One CNIC per person across the whole roster — the lead's own row (sent as row 1) included.
        const cnicDigits = coerceToString(member?.cnic ?? '').replace(
          /\D/g,
          '',
        );
        if (cnicDigits) {
          if (cnicDigits.length !== 13) {
            throw new BadRequestException(
              `${label}: CNIC must be exactly 13 digits.`,
            );
          }
          const prior = seenCnics.get(cnicDigits);
          if (prior) {
            throw new BadRequestException(
              `${label} and ${prior} have the same CNIC. Each student must use their own CNIC.`,
            );
          }
          seenCnics.set(cnicDigits, label);
        }
        const em =
          typeof member?.email === 'string'
            ? member.email.trim().toLowerCase()
            : '';
        if (!em) continue;
        if (em === leadNorm) {
          // The dialog sends the lead's own CNIC as row 1. Keep it: it was validated above and the
          // approved seat / report identity card read it from the lead's profile.
          if (cnicDigits.length === 13) leadCnicFromApply = cnicDigits;
          continue;
        }
        if (seenEmails.has(em)) {
          throw new BadRequestException(
            'Each team member email must appear only once.',
          );
        }
        seenEmails.add(em);
        if (member && typeof member === 'object') {
          const parsedMemberPhone = canonicalizePhoneInput(
            typeof member.mobile === 'string' ? member.mobile : '',
            {
              required: true,
              requiredMessage: 'Each team member needs a valid mobile number.',
            },
          );
          if (parsedMemberPhone.error) {
            throw new BadRequestException(parsedMemberPhone.error);
          }
          member.mobile = parsedMemberPhone.e164;
          // The university each member is declared at must be inside the listing's scope. The
          // account-based check further down only covers members who already have an account.
          const scopeErr = participationScopeError(
            {
              university: member.university,
              department: member.program || member.department,
            },
            opportunity,
            label,
            // The row is what the lead typed; the member's own account (required on a scoped
            // listing) is checked below and is the one that decides a blank department.
            { requireDepartment: false },
          );
          if (scopeErr) throw new BadRequestException(scopeErr);
        }
        sanitized.push(member);
      }
      teamMembersPayload = sanitized;
      const profileCnicDigits = String(user.cnic ?? '').replace(/\D/g, '');
      if (leadCnicFromApply && profileCnicDigits.length !== 13) {
        await this.usersService.update(user.id, { cnic: leadCnicFromApply });
        user.cnic = leadCnicFromApply;
      }
      const capError = teamSizeCapError(sanitized.length, opportunity);
      if (capError) throw new BadRequestException(capError);
    }

    if (isTeamApply) {
      // A "team" of one is an individual application that would later block real teammates.
      if (
        !Array.isArray(teamMembersPayload) ||
        teamMembersPayload.length === 0
      ) {
        throw new BadRequestException(
          'A team application needs at least one teammate besides you. Add a verified member, or apply as an individual.',
        );
      }
      await this.assertTeamMemberEmailsOtpVerified(
        (teamMembersPayload as TeamMemberRow[]).map((m) =>
          typeof m?.email === 'string' ? m.email : '',
        ),
        dto.opportunityId,
      );
    }

    let resolvedTeamId = (dto.team_id || '').trim();
    if (isTeamApply && !resolvedTeamId) {
      do {
        resolvedTeamId = randomUUID();
      } while (
        await this.opportunityApplicationsService.isTeamSlugInUseOnOpportunity(
          dto.opportunityId,
          resolvedTeamId,
        )
      );
    }

    if (
      isTeamApply &&
      Array.isArray(teamMembersPayload) &&
      teamMembersPayload.length > 0
    ) {
      for (const member of teamMembersPayload as TeamMemberRow[]) {
        const rawEmail = typeof member?.email === 'string' ? member.email : '';
        const em = rawEmail.trim().toLowerCase();
        if (em && claimedEmailsOnOpenApplications.has(em)) {
          throw new BadRequestException(
            `${rawEmail} is already listed on another application for this opportunity.`,
          );
        }
      }
      await this.assertTeamMembersNotAlreadySeatedOnOpportunity(
        dto.opportunityId,
        teamMembersPayload as TeamMemberRow[],
      );
    }

    if (isTeamApply && resolvedTeamId) {
      const slugTaken =
        await this.opportunityApplicationsService.isTeamSlugInUseOnOpportunity(
          dto.opportunityId,
          resolvedTeamId,
        );
      if (slugTaken) {
        throw new BadRequestException(
          'This team_id is already used on this opportunity. Use a different team identifier.',
        );
      }
    }

    // Seats: the whole team (lead + members) must fit in what is still free, counting everything
    // already seated or in flight — not just the size of this one team. Checked here to fail fast,
    // and again atomically under the listing's seat lock when the application is inserted.
    const seatCap = resolveTeamSeatCap(
      timelineOf(opportunity)?.volunteers_required,
    );
    const seatsRequested =
      1 + (Array.isArray(teamMembersPayload) ? teamMembersPayload.length : 0);
    if (seatCap > 0) {
      const full = seatsUnavailableMessage(
        seatCap,
        await this.getOccupiedSeats(dto.opportunityId),
        seatsRequested,
      );
      if (full) throw new BadRequestException(full);
    }

    // Every team member who already has an account must be eligible for this opportunity too
    // (a different university / department than the opportunity allows must not ride in on the
    // lead's eligibility). Members without an account yet are checked when they sign up and claim
    // their seat.
    if (
      isTeamApply &&
      Array.isArray(teamMembersPayload) &&
      teamMembersPayload.length > 0
    ) {
      const memberEmails = (teamMembersPayload as TeamMemberRow[])
        .map((m) =>
          typeof m?.email === 'string' ? m.email.trim().toLowerCase() : '',
        )
        .filter(Boolean);
      if (memberEmails.length) {
        const memberUsers = await this.usersRepository
          .createQueryBuilder('u')
          .where('LOWER(TRIM(u.email)) IN (:...memberEmails)', { memberEmails })
          .getMany();
        if (
          collectOpportunityUniversityAllowlist(opportunity).length > 0 ||
          collectOpportunityDepartmentAllowlist(opportunity).length > 0
        ) {
          const known = new Set(
            memberUsers.map((u) => (u.email || '').trim().toLowerCase()),
          );
          const unknown = memberEmails.filter((e) => !known.has(e));
          if (unknown.length) {
            throw new BadRequestException(
              `${unknown.join(', ')} ${unknown.length === 1 ? 'has' : 'have'} no CIEL student account. This opportunity is limited to selected universities, so every teammate must register on CIEL first.`,
            );
          }
          for (const u of memberUsers) {
            const problem = this.teammateScopeProblem(
              u,
              opportunity,
              (u.email || '').toLowerCase(),
            );
            if (problem) throw new BadRequestException(problem);
          }
        }
        for (const memberUser of memberUsers) {
          const memberElig = this.getOpportunityEligibility(
            memberUser,
            opportunity,
          );
          if (!memberElig.eligible) {
            throw new ForbiddenException(
              `${memberUser.email} cannot join this opportunity: ${memberElig.message}`,
            );
          }
        }
      }
    }

    const applyPhone = canonicalizePhoneInput(dto.contact_phone_e164, {
      required: !isTeamApply,
      requiredMessage: 'Enter a valid mobile number.',
    });
    if (applyPhone.error) throw new BadRequestException(applyPhone.error);

    const applyPayload: Record<string, unknown> = {
      participation_type: isTeamApply ? 'team' : dto.participation_type,
      primary_faculty_email: dto.primary_faculty_email,
      secondary_faculty_email: dto.secondary_faculty_email,
      team_id: isTeamApply ? resolvedTeamId : dto.team_id,
      team_members: teamMembersPayload,
      contact_phone_e164: applyPhone.e164 || undefined,
      attendance_approver_type: attendanceApproverType,
    };

    const saved = await this.opportunityApplicationsService.createApplication(
      {
        studentUserId: userId,
        opportunityId: dto.opportunityId,
        primaryFacultyEmail: dto.primary_faculty_email,
        secondaryFacultyEmail: dto.secondary_faculty_email,
        attendanceApproverType,
        applyPayload,
      },
      { seats: seatCap, requested: seatsRequested },
    );

    if (
      dto.primary_faculty_email &&
      saved.internalStatus === 'pending_faculty'
    ) {
      await this.mailService.sendFacultyApprovalRequest(
        dto.primary_faculty_email,
        user.name,
        opportunity.title,
        saved.id,
        '/dashboard/faculty/join-applications',
      );
    }

    if (dto.secondary_faculty_email) {
      await this.mailService.sendFacultyCollaboratorNotice(
        dto.secondary_faculty_email,
        user.name,
        opportunity.title,
      );
    }

    await this.mailService.sendApplicationSubmitted(
      user.email,
      user.name,
      opportunity.title,
    );

    return {
      success: true,
      data: {
        application_id: saved.id,
        application_status:
          this.opportunityApplicationsService.toPublicApplicationStatus(
            saved.internalStatus,
          ),
        application_stage: this.opportunityApplicationsService.applicationStage(
          saved.internalStatus,
        ),
        application_internal_status: saved.internalStatus,
      },
      message: 'Application submitted successfully',
    };
  }

  remindFacultyForApplication(userId: string, id: string) {
    return this.opportunityApplicationsService.remindFaculty(userId, id);
  }

  async withdrawApplication(userId: string, id: string) {
    const pipelineWithdraw = await this.opportunityApplicationsService.withdraw(
      userId,
      id,
    );
    if (pipelineWithdraw) {
      return pipelineWithdraw;
    }

    const application = await this.participantRepository.findOne({
      where: { id, studentId: userId },
    });

    if (!application) {
      throw new NotFoundException('Application not found');
    }

    if (application.status !== 'pending') {
      throw new BadRequestException('Can only withdraw pending applications');
    }

    await this.participantRepository.remove(application);

    return {
      success: true,
      message: 'Application withdrawn successfully',
    };
  }

  async getReports(userId: string, organisationId: string) {
    // Find all applications/participants for this user in opportunities from this organisation
    const activeApplications = await this.participantRepository.find({
      where: {
        studentId: userId,
        project: {
          organizationId: organisationId,
        },
      },
      relations: ['project', 'project.organization'],
    });

    // Fetch verified timesheets for these opportunities
    const verifiedTimesheets = await this.timesheetsRepository.find({
      where: { studentId: userId, status: 'verified' },
      relations: ['opportunity'],
    });

    // Format data
    const reports = activeApplications.map((app) => {
      const requiredHours = timelineOf(app.project)?.expected_hours || 0;
      const hoursDone = verifiedTimesheets
        .filter((t) => t.opportunityId === app.projectId)
        .reduce((sum, t) => sum + t.hours, 0);

      // Determine report status based on hours
      let reportStatus = 'Pending';
      if (hoursDone >= requiredHours && requiredHours > 0)
        reportStatus = 'Completed';
      else if (hoursDone > 0) reportStatus = 'In Progress';

      return {
        id: app.id,
        opportunityId: app.project.id,
        projectName: app.project.title,
        startDate: app.createdAt,
        endDate: timelineOf(app.project)?.end_date || null,
        totalHours: hoursDone,
        requiredHours: requiredHours,
        status: reportStatus,
        partnerName: app.project.organization?.name || 'Unknown Partner',
        partnerLogo: app.project.organization?.logoUrl || null,
        certificateUrl: null, // Logic for certificate can go here
      };
    });

    return {
      success: true,
      data: reports,
    };
  }

  private resolveImpactStudentId(
    requestingUserId: string,
    role: string | undefined,
    body?: { student_id?: string; studentId?: string },
  ): string {
    const requested = (body?.student_id || body?.studentId || '').trim();
    if (
      requested &&
      (role === UserRole.SUPER_ADMIN || requested === requestingUserId)
    ) {
      return requested;
    }
    return requestingUserId;
  }

  private hasMeaningfulImpactObjectValue(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    return Object.values(value as Record<string, unknown>).some((v) => {
      if (Array.isArray(v)) return v.length > 0;
      if (v && typeof v === 'object')
        return this.hasMeaningfulImpactObjectValue(v);
      return v !== null && v !== undefined && coerceToString(v).trim() !== '';
    });
  }

  private reportRequiresPartnerApproval(report: StudentReport): boolean {
    return this.reportPartnerApprovalSettings.reportRequiresPartnerApprovalSync(
      report,
      (value) => this.hasMeaningfulImpactObjectValue(value),
    );
  }

  private isApprovedImpactReport(r: StudentReport): boolean {
    if (
      r.status === 'rejected' ||
      r.partner_status === 'rejected' ||
      r.admin_status === 'rejected' ||
      r.faculty_status === 'rejected'
    ) {
      return false;
    }

    const hasFinalStatus =
      r.status === 'verified' ||
      r.status === 'paid' ||
      (r.admin_status === 'approved' &&
        ['submitted', 'partner_verified'].includes(r.status));
    const partnerApproved =
      !this.reportRequiresPartnerApproval(r) ||
      isReportPartnerStepSatisfied(r.partner_status);

    return hasFinalStatus && partnerApproved && r.admin_status === 'approved';
  }

  /** UI status for CII rows that are not fully certified yet. */
  private deriveImpactReportPipelineStatus(r: StudentReport): string {
    if (
      r.status === 'rejected' ||
      r.partner_status === 'rejected' ||
      r.admin_status === 'rejected'
    ) {
      return 'rejected';
    }
    if (
      r.status === 'verified' &&
      (r.partner_status !== 'approved' || r.admin_status !== 'approved')
    ) {
      return 'under_review';
    }
    return 'under_review';
  }

  private toImpactNumber(value: unknown): number | null {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }
    if (typeof value !== 'string') {
      return null;
    }
    const match = value.replace(/,/g, '').match(/-?\d+(\.\d+)?/);
    if (!match) {
      return null;
    }
    const parsed = Number(match[0]);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private getReportProjectId(report: StudentReport): string | null {
    return report.opportunityId || report.project_id || null;
  }

  private getImpactReportDate(report: StudentReport): Date {
    return report.submission_date
      ? new Date(report.submission_date)
      : new Date(report.createdAt);
  }

  private getImpactReportHours(report: StudentReport): number {
    const section1 = report.section1 as
      | {
          metrics?: { total_verified_hours?: unknown };
          attendance_logs?: Array<{
            hours?: unknown;
            approval_status?: unknown;
            approvalStatus?: unknown;
          }>;
          team_lead?: { hours?: unknown };
        }
      | undefined;
    const section4 = report.section4 as { my_hours?: unknown } | undefined;

    // Same hours the wall, flashcard and certificate show: the larger of the stored
    // (approved-only) count and the non-rejected logged hours.
    // Logs sometimes store text such as "3.5 hours"; read them leniently too (rejected excluded).
    const lenientLogHours = Array.isArray(section1?.attendance_logs)
      ? section1.attendance_logs
          .filter(
            (log) =>
              String(
                (log?.approval_status ?? log?.approvalStatus ?? '') as string,
              )
                .trim()
                .toLowerCase() !== 'rejected',
          )
          .reduce((sum, log) => sum + (this.toImpactNumber(log?.hours) ?? 0), 0)
      : 0;
    const shownHours = Math.max(
      resolveReportDisplayHours(section1 as ReportFlashSource['section1']),
      lenientLogHours,
    );
    if (shownHours > 0) {
      return shownHours;
    }

    return (
      this.toImpactNumber(section4?.my_hours) ??
      this.toImpactNumber(section1?.team_lead?.hours) ??
      0
    );
  }

  private isPendingImpactReport(report: StudentReport): boolean {
    return (
      report.status !== 'draft' &&
      report.status !== 'rejected' &&
      report.partner_status !== 'rejected' &&
      report.admin_status !== 'rejected' &&
      !this.isApprovedImpactReport(report)
    );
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

  private pickPdfUrlFromReport(report: StudentReport): string | null {
    const buckets = [
      report.section8,
      report.section2,
      report.section5,
      report.section7,
      report.section10,
    ];
    const urls = buckets.flatMap((b) => this.collectHttpsUrls(b));
    return urls.find((u) => /\.pdf($|\?)/i.test(u)) ?? null;
  }

  private pickCertificateUrlFromReport(report: StudentReport): string | null {
    const buckets = [
      report.section8,
      report.section2,
      report.section3,
      report.section5,
      report.section11,
    ];
    const urls = buckets.flatMap((b) => this.collectHttpsUrls(b));
    return (
      urls.find((u) => /certificat/i.test(u) || /\/certificates?\//i.test(u)) ??
      null
    );
  }

  private impactActivityStatus(
    kind: 'hours_log' | 'cii_report',
    participation: Participation | undefined,
    opportunity: Opportunity | undefined,
  ): 'verified' | 'certified' | 'archived' {
    if (kind === 'cii_report') {
      return 'certified';
    }
    const oppStatus = (opportunity?.status || '').toLowerCase();
    const closedOpp = [
      'closed',
      'completed',
      'complete',
      'verified',
      'finalized',
    ].includes(oppStatus);
    if (participation?.status === 'finalized' && closedOpp) {
      return 'archived';
    }
    return 'verified';
  }

  /** Matches student-reports team canonical rules (DB `participations`). */
  private looksLikeImpactUuid(value?: string | null): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      (value || '').trim(),
    );
  }

  private async getTeamLeadParticipantStudentId(
    projectId: string,
    scope?: { teamId?: string | null; applicationId?: string | null },
  ): Promise<string | null> {
    return findCanonicalTeamLeadStudentId(
      this.participantRepository,
      projectId,
      scope,
    );
  }

  /**
   * Canonical `student_reports` row for a project (team lead's) when the viewer is a teammate.
   * Mirrors `StudentReportsService.resolveReportRecordForParticipantRead` for impact APIs.
   */
  private async resolveImpactReportCandidate(
    viewerStudentId: string,
    projectKey: string,
  ): Promise<StudentReport | null> {
    const key = projectKey.trim();
    if (!this.looksLikeImpactUuid(key)) return null;

    const mine = await findPreferredProjectEnrollment(
      this.participantRepository,
      viewerStudentId,
      key,
    );

    const fetchLatestRow = async (sid: string) =>
      this.studentReportsRepository.findOne({
        where: [
          { studentId: sid, opportunityId: key },
          { studentId: sid, project_id: key },
        ],
        relations: ['opportunity', 'opportunity.organization'],
        order: { createdAt: 'DESC' },
      });

    if (mine && enrollmentLooksLikeTeam(mine)) {
      const leadId = await resolveCanonicalLeadStudentIdForViewer(
        this.participantRepository,
        key,
        mine,
      );
      if (leadId && leadId !== viewerStudentId) {
        const leaderReport = await fetchLatestRow(leadId);
        if (leaderReport) return leaderReport;
      }
    }

    return fetchLatestRow(viewerStudentId);
  }

  /** Teammates may read approved CII / certificates for the team lead's report on the same project. */
  private async participantMayAccessApprovedTeamImpactReport(
    requestingStudentId: string,
    report: StudentReport,
  ): Promise<boolean> {
    if (!requestingStudentId || !report.studentId) return false;
    if (report.studentId === requestingStudentId) return true;

    const projKey = this.getReportProjectId(report);
    const pid = (projKey || '').trim();
    if (!this.looksLikeImpactUuid(pid)) return false;

    const mine = await findPreferredProjectEnrollment(
      this.participantRepository,
      requestingStudentId,
      pid,
    );
    if (!mine || !enrollmentLooksLikeTeam(mine)) return false;

    const roster = await loadSameTeamParticipations(
      this.participantRepository,
      pid,
      mine,
    );
    if (roster.some((row) => row.studentId === report.studentId)) return true;

    const leadId = await resolveCanonicalLeadStudentIdForViewer(
      this.participantRepository,
      pid,
      mine,
    );
    return Boolean(leadId && leadId === report.studentId);
  }

  private async getApprovedOwnedReport(
    requestingUserId: string,
    role: string | undefined,
    reportId: string,
    query?: { student_id?: string; studentId?: string },
  ): Promise<StudentReport> {
    const studentId = this.resolveImpactStudentId(
      requestingUserId,
      role,
      query,
    );
    const report = await this.studentReportsRepository.findOne({
      where: { id: reportId },
      relations: ['opportunity', 'opportunity.organization'],
    });
    if (!report) {
      throw new NotFoundException('Report not found');
    }
    const mayAccess =
      report.studentId === studentId ||
      (await this.participantMayAccessApprovedTeamImpactReport(
        studentId,
        report,
      ));
    if (!mayAccess) {
      throw new ForbiddenException('Access denied');
    }
    if (!this.isApprovedImpactReport(report)) {
      throw new NotFoundException('Report not available');
    }
    return report;
  }

  async getImpactHistory(
    requestingUserId: string,
    role: string | undefined,
    body?: { student_id?: string; studentId?: string },
  ) {
    const studentId = this.resolveImpactStudentId(requestingUserId, role, body);

    const [timesheets, reports, participations] = await Promise.all([
      this.timesheetsRepository.find({
        where: { studentId, status: In(['verified', 'pending']) },
        relations: ['opportunity', 'opportunity.organization'],
        order: { createdAt: 'DESC' },
      }),
      this.studentReportsRepository.find({
        where: { studentId },
        relations: ['opportunity', 'opportunity.organization'],
        order: { createdAt: 'DESC' },
      }),
      this.participantRepository.find({
        where: { studentId },
      }),
    ]);

    const participationByProject = new Map(
      participations.map((p) => [p.projectId, p]),
    );
    const ownedApprovedReports = reports.filter((r) =>
      this.isApprovedImpactReport(r),
    );
    const seenApprovedId = new Set(ownedApprovedReports.map((r) => r.id));
    const approvedReports = [...ownedApprovedReports];
    for (const p of participations) {
      const pid = (p.projectId ?? '').trim();
      if (!this.looksLikeImpactUuid(pid)) {
        continue;
      }
      const cand = await this.resolveImpactReportCandidate(studentId, pid);
      if (
        cand &&
        this.isApprovedImpactReport(cand) &&
        !seenApprovedId.has(cand.id)
      ) {
        seenApprovedId.add(cand.id);
        approvedReports.push(cand);
      }
    }
    approvedReports.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const verifiedTimesheets = timesheets.filter(
      (t) => t.status === 'verified',
    );
    const pendingTimesheets = timesheets.filter((t) => t.status === 'pending');
    const visibleReports = reports.filter((r) => r.status !== 'draft');
    const pendingReports = visibleReports.filter((r) =>
      this.isPendingImpactReport(r),
    );

    const verifiedTimesheetProjectIds = new Set(
      verifiedTimesheets.map((t) => t.opportunityId).filter(Boolean),
    );
    const pendingTimesheetProjectIds = new Set(
      pendingTimesheets.map((t) => t.opportunityId).filter(Boolean),
    );
    const reportHoursForTotals = (
      report: StudentReport,
      coveredProjectIds: Set<string>,
    ) => {
      const projectId = this.getReportProjectId(report);
      if (projectId && coveredProjectIds.has(projectId)) {
        return 0;
      }
      return this.getImpactReportHours(report);
    };

    const reportTotalHours = approvedReports.reduce(
      (sum, r) => sum + reportHoursForTotals(r, verifiedTimesheetProjectIds),
      0,
    );
    const reportPendingHours = pendingReports.reduce(
      (sum, r) => sum + reportHoursForTotals(r, pendingTimesheetProjectIds),
      0,
    );

    const totalHours =
      verifiedTimesheets.reduce((sum, t) => sum + t.hours, 0) +
      reportTotalHours;
    const pendingHours =
      pendingTimesheets.reduce((sum, t) => sum + t.hours, 0) +
      reportPendingHours;

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const reportHoursThisMonth = approvedReports
      .filter((r) => this.getImpactReportDate(r) >= startOfMonth)
      .reduce(
        (sum, r) => sum + reportHoursForTotals(r, verifiedTimesheetProjectIds),
        0,
      );
    const reportPendingHoursThisMonth = pendingReports
      .filter((r) => this.getImpactReportDate(r) >= startOfMonth)
      .reduce(
        (sum, r) => sum + reportHoursForTotals(r, pendingTimesheetProjectIds),
        0,
      );
    const hoursThisMonth =
      verifiedTimesheets
        .filter((t) => new Date(t.createdAt) >= startOfMonth)
        .reduce((sum, t) => sum + t.hours, 0) + reportHoursThisMonth;
    const pendingHoursThisMonth =
      pendingTimesheets
        .filter((t) => new Date(t.createdAt) >= startOfMonth)
        .reduce((sum, t) => sum + t.hours, 0) + reportPendingHoursThisMonth;

    const projectIdsFromHours = new Set(
      verifiedTimesheets.map((t) => t.opportunityId).filter(Boolean),
    );
    const projectIdsFromReports = new Set(
      approvedReports
        .map((r) => this.getReportProjectId(r))
        .filter(Boolean) as string[],
    );
    const projectsCompleted = new Set([
      ...projectIdsFromHours,
      ...projectIdsFromReports,
    ]).size;

    const scoresFromReports = approvedReports
      .map((r) => resolveDisplayCii(r))
      .filter((n): n is number => n != null && Number.isFinite(n));
    const maxReportScore = scoresFromReports.length
      ? Math.max(...scoresFromReports)
      : null;

    // No fabricated fallback: an impact score is a 0-100 CII value only a verified report
    // produces. Without one, we report null rather than a made-up number in that range.
    const impactScore =
      maxReportScore != null ? Math.round(maxReportScore) : null;

    let impactPercentile: string | null = null;
    if (impactScore != null) {
      const scoredStudents = await this.studentReportsRepository
        .createQueryBuilder('r')
        .select('r.studentId', 'studentId')
        .addSelect(
          `MAX((r.section11->>'ai_generated_impact_score')::numeric)`,
          'maxScore',
        )
        .where('r.status = :status', { status: 'verified' })
        .andWhere(`r.section11->>'ai_generated_impact_score' IS NOT NULL`)
        .groupBy('r.studentId')
        .getRawMany<{ studentId: string; maxScore: string }>();
      const totalScored = scoredStudents.length;
      if (totalScored > 0) {
        const scoredBelowOrEqual = scoredStudents.filter(
          (s) => Number(s.maxScore) <= impactScore,
        ).length;
        const percentileRank = Math.round(
          (100 * scoredBelowOrEqual) / totalScored,
        );
        impactPercentile =
          totalScored < 5
            ? null // too few peers scored yet for a percentile to mean anything
            : `Top ${Math.max(1, 100 - percentileRank)}%`;
      }
    }

    const basePrefix = '/api/v1/students/impact';

    const latestApprovedReportByOpp = new Map<string, StudentReport>();
    for (const r of approvedReports) {
      const oid = this.getReportProjectId(r);
      if (oid && !latestApprovedReportByOpp.has(oid)) {
        latestApprovedReportByOpp.set(oid, r);
      }
    }

    const activities: Record<string, unknown>[] = [];

    for (const t of timesheets) {
      const oppId = t.opportunityId;
      const part = oppId ? participationByProject.get(oppId) : undefined;
      const baseRecordStatus = oppId
        ? this.impactActivityStatus('hours_log', part, t.opportunity)
        : 'verified';
      const recordStatus =
        t.status === 'pending' ? 'pending_verification' : baseRecordStatus;
      const participationMode =
        part?.participationMode === 'team' ||
        part?.participationMode === 'individual'
          ? part.participationMode
          : null;
      const linkedReport = oppId
        ? latestApprovedReportByOpp.get(oppId)
        : undefined;
      const certFromReport = linkedReport
        ? this.pickCertificateUrlFromReport(linkedReport)
        : null;
      const pdfFromReport = linkedReport
        ? this.pickPdfUrlFromReport(linkedReport)
        : null;

      activities.push({
        id: t.id,
        title: t.opportunity?.title || 'Logged hours',
        organization: t.opportunity?.organization?.name || 'Unknown Org',
        date: t.createdAt.toISOString().split('T')[0],
        hours: t.hours,
        sdg: t.opportunity?.sdg || 'General',
        record_type: 'hours_log',
        status: recordStatus,
        timesheet_status: t.status,
        participation: participationMode,
        project_id: oppId ?? null,
        opportunity_id: oppId ?? null,
        report_id: linkedReport?.id ?? null,
        actions: {
          certificate_url:
            linkedReport && t.status === 'verified'
              ? (certFromReport ??
                `${basePrefix}/certificates/${linkedReport.id}/download`)
              : null,
          pdf_url:
            linkedReport && t.status === 'verified'
              ? (pdfFromReport ??
                `${basePrefix}/reports/${linkedReport.id}/pdf`)
              : null,
          cii_url:
            linkedReport && t.status === 'verified'
              ? `${basePrefix}/cii/${linkedReport.id}`
              : null,
          ai_report_url:
            linkedReport && t.status === 'verified'
              ? `${basePrefix}/ai-reports/${linkedReport.id}`
              : null,
          results_url: oppId ? `${basePrefix}/projects/${oppId}/results` : null,
        },
      });
    }

    for (const r of visibleReports) {
      const oppId = this.getReportProjectId(r);
      const part = oppId ? participationByProject.get(oppId) : undefined;
      const participationMode =
        part?.participationMode === 'team' ||
        part?.participationMode === 'individual'
          ? part.participationMode
          : null;
      const s11 = (r.section11 || {}) as {
        ai_generated_impact_score?: number;
        institutional_alignment_score?: number;
      };
      const isApproved = this.isApprovedImpactReport(r);
      const pdfDirect = this.pickPdfUrlFromReport(r);
      const certDirect = this.pickCertificateUrlFromReport(r);

      if (isApproved) {
        activities.push({
          id: r.id,
          title: r.opportunity?.title || 'Impact report',
          organization: r.opportunity?.organization?.name || 'Unknown Org',
          date: r.submission_date
            ? new Date(r.submission_date).toISOString().split('T')[0]
            : r.createdAt.toISOString().split('T')[0],
          hours: this.getImpactReportHours(r),
          sdg: r.opportunity?.sdg || 'General',
          record_type: 'cii_report',
          status: 'certified',
          report_status: r.status,
          partner_status: r.partner_status,
          admin_status: r.admin_status,
          report_submitted_at: r.reportSubmittedAt ?? null,
          partner_approved_at: r.partnerApprovedAt ?? null,
          admin_approved_at: r.adminApprovedAt ?? null,
          participation: participationMode,
          project_id: oppId,
          opportunity_id: oppId,
          report_id: r.id,
          cii_score: resolveDisplayCii(r),
          institutional_alignment_score:
            s11.institutional_alignment_score ?? null,
          actions: {
            certificate_url:
              certDirect ?? `${basePrefix}/certificates/${r.id}/download`,
            pdf_url: pdfDirect ?? `${basePrefix}/reports/${r.id}/pdf`,
            cii_url: `${basePrefix}/cii/${r.id}`,
            ai_report_url: `${basePrefix}/ai-reports/${r.id}`,
            results_url: oppId
              ? `${basePrefix}/projects/${oppId}/results`
              : null,
          },
        });
      } else {
        const pipelineStatus = this.deriveImpactReportPipelineStatus(r);
        activities.push({
          id: r.id,
          title: r.opportunity?.title || 'Impact report',
          organization: r.opportunity?.organization?.name || 'Unknown Org',
          date: r.submission_date
            ? new Date(r.submission_date).toISOString().split('T')[0]
            : r.createdAt.toISOString().split('T')[0],
          hours: this.getImpactReportHours(r),
          sdg: r.opportunity?.sdg || 'General',
          record_type: 'cii_report',
          status: pipelineStatus,
          report_status: r.status,
          partner_status: r.partner_status,
          admin_status: r.admin_status,
          report_submitted_at: r.reportSubmittedAt ?? null,
          partner_approved_at: r.partnerApprovedAt ?? null,
          admin_approved_at: r.adminApprovedAt ?? null,
          participation: participationMode,
          project_id: oppId,
          opportunity_id: oppId,
          report_id: r.id,
          cii_score: resolveDisplayCii(r),
          institutional_alignment_score:
            s11.institutional_alignment_score ?? null,
          actions: {
            certificate_url: null,
            pdf_url: null,
            cii_url: null,
            ai_report_url: null,
            results_url: oppId
              ? `${basePrefix}/projects/${oppId}/results`
              : null,
          },
        });
      }
    }

    activities.sort((a, b) => String(b.date).localeCompare(String(a.date)));

    return {
      success: true,
      data: {
        total_hours: totalHours,
        pending_hours: pendingHours,
        total_logged_hours: totalHours + pendingHours,
        hours_this_month: hoursThisMonth,
        pending_hours_this_month: pendingHoursThisMonth,
        projects_completed: projectsCompleted,
        impact_score: impactScore,
        impact_percentile: impactPercentile,
        activities,
      },
    };
  }

  /**
   * "My Rankings" — where each of the student's own verified Community Service reports stands
   * on CII against three live-computed cohorts: the same supervising faculty's students, the same
   * university, and the whole CIEL PK network. Mirrors getImpactHistory()'s percentile precedent
   * (live, not a stored "official run" snapshot) and reuses the same verified/CII definitions the
   * Community Award model already uses, so a report counts as "verified" identically everywhere.
   */
  async getCommunityServiceRankings(studentId: string) {
    const MIN_COHORT = 3; // a rank inside a smaller pool ("#1 of 1") is misleading, so it's suppressed

    const allReports = await this.studentReportsRepository.find({
      relations: ['student', 'opportunity'],
    });

    const uniKey = (r: StudentReport): string | null => {
      const raw =
        r.student?.university ||
        r.student?.institution ||
        (r.section1 as { team_lead?: { university?: string } } | null)
          ?.team_lead?.university ||
        '';
      const trimmed = String(raw).trim().toLowerCase();
      return trimmed || null;
    };

    type Scored = {
      id: string;
      studentId: string;
      facultyId: string | null;
      uni: string | null;
      cii: number;
    };
    const eligible: Scored[] = [];
    for (const r of allReports) {
      const types = r.opportunity?.types;
      if (
        !Array.isArray(types) ||
        !types.some(
          (t) => String(t).trim().toLowerCase() === 'community service',
        )
      )
        continue;
      if (
        !isCommunityAwardMedalReport({
          status: r.status,
          faculty_status: r.faculty_status,
          admin_status: r.admin_status,
        })
      )
        continue;
      // Locked v4.5 CII first (same score the wall, flashcards and the NPE ranking use), then legacy section11.
      const cii = resolveDisplayCii(
        r as unknown as Parameters<typeof resolveDisplayCii>[0],
      );
      if (cii == null) continue;
      eligible.push({
        id: r.id,
        studentId: r.studentId,
        facultyId: r.facultyId ?? null,
        uni: uniKey(r),
        cii,
      });
    }

    const rankWithin = (
      pool: Scored[],
      cii: number,
    ): { rank: number; of: number } | null => {
      if (pool.length < MIN_COHORT) return null;
      return {
        rank: 1 + pool.filter((p) => p.cii > cii).length,
        of: pool.length,
      };
    };

    const mine = allReports.filter(
      (r) => r.studentId === studentId && eligible.some((e) => e.id === r.id),
    );

    const official = await this.loadOfficialStandings(mine.map((r) => r.id));

    return {
      success: true,
      data: mine.map((r) => {
        const scored = eligible.find((e) => e.id === r.id)!;
        const facultyPool = scored.facultyId
          ? eligible.filter((e) => e.facultyId === scored.facultyId)
          : [];
        const universityPool = scored.uni
          ? eligible.filter((e) => e.uni === scored.uni)
          : [];
        return {
          id: r.id,
          opportunityId: r.opportunityId ?? null,
          title: r.opportunity?.title ?? 'Community Service project',
          cii: scored.cii,
          facultyRank: rankWithin(facultyPool, scored.cii),
          universityRank: rankWithin(universityPool, scored.cii),
          networkRank: rankWithin(eligible, scored.cii),
          awardBadges: r.awardBadges ?? [],
          awardBadgeHistory: r.awardBadgeHistory ?? [],
          // Published (official) NPE ranking — takes precedence over the live CII position above.
          official: official.get(r.id) ?? { national: null, university: null },
        };
      }),
    };
  }
}
