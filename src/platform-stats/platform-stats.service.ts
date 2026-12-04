import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { UserRole } from '../users/enums/user-role.enum';
import { Organization } from '../organizations/entities/organization.entity';
import { Opportunity } from '../opportunities/entities/opportunity.entity';
import { Participation } from '../engagement/entities/participant.entity';
import { AttendanceLog } from '../engagement/entities/attendance-log.entity';
import { StudentReport } from '../reports/entities/student-report.entity';
import { CourseProjectEntry } from '../paths/entities/course-project-entry.entity';
import { FypEntry } from '../paths/entities/fyp-entry.entity';
import { VentureEntry } from '../paths/entities/venture-entry.entity';
import { computeVentureGates } from '../paths/venture-gates.util';
import { QuickWorkLog } from '../quick-work/entities/quick-work-log.entity';
import { normalizeCityKey, PAKISTAN_CITY_GEO } from './pakistan-geo';
import { isTestListingTitle } from '../common/test-listing.util';
import { resolveScoringCii } from '../reports/community-award.util';
import { pickCiiV45DisplayBadge } from '../reports/cii-v4-5-display.util';
import {
  QUICK_WORK_LEDGER_PATH,
  QuickWorkLedgerEntry,
  quickWorkLedgerEntry,
} from './quick-work-ledger.util';
import {
  DIVIDEND_HOURLY_RATE_PKR,
  beneficiariesFromSection4,
  communityDividendPkr,
  dedupePartnerNames,
  creditPairOnce,
  hoursFromReportSection1,
  membersFromReportSection1,
  isPlaceholderPartnerOrg,
  partnerNamesFromSection7,
  verifiedRecordWhere,
  normalizePartnerKey,
  pkrFromResources,
  sdgsFromVerifiedReport,
  servingMemberKey,
  isServedParticipationStatus,
  reportingUnitKey,
} from './platform-stats.ledger.util';

export type CityImpactStat = {
  id: string;
  name: string;
  province: string;
  lat: number;
  lon: number;
  peopleServing: number;
  peopleServed: number;
  verifiedHours: number;
  resourcesDeployedPkr: number;
  outOfPocketPkr: number;
  communityDividendPkr: number;
  verifiedReports: number;
  sdgs: number[];
  partners: string[];
};

export type RecentActivityItem = {
  city: string | null;
  hours: number;
  beneficiaries: number;
  partnerName: string | null;
  verifiedAt: string;
};

export type SdgProjectItem = {
  title: string;
  city: string | null;
  path: string;
  verifiedAt: string;
};

export type SdgImpactStat = {
  number: number;
  projects: number;
  attributedHours: number;
  peopleServed: number;
  cities: number;
  items: SdgProjectItem[];
};

export type PlatformStatsPayload = {
  contributors: number;
  impact_hours: number | null;
  impact_hours_label: string | null;
  universities: number;
  sdgs_impacted: number;
  students_enrolled: number;
  engagement_hours: number;
  sdgs_covered: number;
  active_projects: number;
  avg_cii_score: number;
  verified_records: number;
  people_reached: number;
  /** Sum of unique team members on each project that has a verified/paid report (not just the students who submitted). */
  people_serving: number;
  report_verified_hours: number;
  resources_deployed_pkr: number;
  out_of_pocket_pkr: number;
  community_dividend_pkr: number;
  dividend_hourly_rate_pkr: number;
  partner_organisations: number;
  verified_projects_all_paths: number;
  verified_by_path: {
    community_service: number;
    course_project: number;
    fyp_thesis: number;
    startup_business: number;
  };
  cities_live: number;
  sdgs_touched_by_reports: number;
  partners_come_back_pct: number;
  cities: CityImpactStat[];
  recent_activity: RecentActivityItem[];
  /** The verified Community Service record with the highest CIEL PK-approved CII (homepage spotlight). */
  top_community_record: TopCommunityRecord | null;
  sdgs: SdgImpactStat[];
};

const PUBLIC_LIVE_STATUSES = ['active', 'live', 'open', 'recruiting'];

const CONTRIBUTOR_PARTICIPATION_STATUSES = [
  'approved',
  'finalized',
  'verified',
  'accepted',
];

export type TopCommunityRecord = {
  title: string;
  city: string | null;
  sdgs: number[];
  cii: number;
  badge: string | null;
  verifiedAt: string;
};

type VerifiedReportLite = Pick<
  StudentReport,
  'id' | 'opportunityId' | 'project_id' | 'section11' | 'ciiV45' | 'ciiV45Lock'
> & { opportunity?: { title?: string | null } | null };

/**
 * Average of the CII each verified report actually publishes: the CIEL PK-approved (locked) CII,
 * or the Section 11 score of a report approved before the CII analyser. Reports with no score are
 * left out rather than counted as zero.
 */
export function averagePublishedCii(
  reports: ReadonlyArray<
    Pick<StudentReport, 'section11' | 'ciiV45' | 'ciiV45Lock'>
  >,
): number {
  const scores = reports
    .map((r) =>
      resolveScoringCii({
        section11: r.section11 as Record<string, unknown> | null,
        ciiV45: (r.ciiV45 ?? null) as never,
        ciiV45Lock: (r.ciiV45Lock ?? null) as never,
      }),
    )
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (!scores.length) return 0;
  return Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
}

@Injectable()
export class PlatformStatsService {
  private readonly logger = new Logger(PlatformStatsService.name);

  constructor(
    @InjectRepository(User) private readonly usersRepository: Repository<User>,
    @InjectRepository(Organization)
    private readonly organizationsRepository: Repository<Organization>,
    @InjectRepository(Opportunity)
    private readonly opportunitiesRepository: Repository<Opportunity>,
    @InjectRepository(Participation)
    private readonly participationsRepository: Repository<Participation>,
    @InjectRepository(AttendanceLog)
    private readonly attendanceLogsRepository: Repository<AttendanceLog>,
    @InjectRepository(StudentReport)
    private readonly studentReportsRepository: Repository<StudentReport>,
    @InjectRepository(CourseProjectEntry)
    private readonly courseProjectRepository: Repository<CourseProjectEntry>,
    @InjectRepository(FypEntry)
    private readonly fypRepository: Repository<FypEntry>,
    @InjectRepository(VentureEntry)
    private readonly ventureRepository: Repository<VentureEntry>,
    @InjectRepository(QuickWorkLog)
    private readonly quickWorkLogRepository: Repository<QuickWorkLog>,
  ) {}

  async getAggregatedStats(): Promise<PlatformStatsPayload> {
    const [quickWork, verifiedReports] = await Promise.all([
      this.loadApprovedQuickWork(),
      this.loadVerifiedReportsLite(),
    ]);
    const [
      contributors,
      studentsEnrolled,
      universities,
      opportunities,
      engagementHours,
      avgCiiScore,
      verifiedRecords,
      communityLedger,
      verifiedByPath,
    ] = await Promise.all([
      this.countDistinctContributors(quickWork),
      this.countStudentsEnrolled(),
      this.countApprovedUniversities(),
      this.opportunitiesRepository.find({
        where: { status: In(PUBLIC_LIVE_STATUSES) },
        select: [
          'id',
          'sdg',
          'sdg_info',
          'secondary_sdgs',
          'participation_scope',
          'visibility_and_academic_linkage',
          'visibility',
        ],
      }),
      this.sumEngagementHours(quickWork),
      Promise.resolve(averagePublishedCii(verifiedReports)),
      Promise.resolve(verifiedReports.length + quickWork.length),
      this.computeCommunityLedger(quickWork),
      this.countVerifiedByPath(quickWork, verifiedReports),
    ]);

    const activeProjects = opportunities.length;

    const impactHoursRaw = process.env.PLATFORM_STATS_IMPACT_HOURS;
    let configuredImpactHours: number | null = null;
    if (impactHoursRaw != null && impactHoursRaw.trim() !== '') {
      const n = parseInt(impactHoursRaw.trim(), 10);
      if (!Number.isNaN(n) && n >= 0) {
        configuredImpactHours = n;
      }
    }

    const impact_hours = configuredImpactHours ?? engagementHours;
    const defaultLabel = 'Launching Pilot';
    const impact_hours_label =
      configuredImpactHours == null && engagementHours === 0
        ? process.env.PLATFORM_STATS_IMPACT_HOURS_LABEL?.trim() || defaultLabel
        : null;

    const sdgsImpacted = Math.min(17, communityLedger.sdgsTouched);

    return {
      contributors,
      impact_hours,
      impact_hours_label,
      universities,
      sdgs_impacted: sdgsImpacted,
      students_enrolled: studentsEnrolled,
      engagement_hours: engagementHours,
      sdgs_covered: sdgsImpacted,
      active_projects: activeProjects,
      avg_cii_score: avgCiiScore,
      verified_records: verifiedRecords,
      people_reached: communityLedger.peopleReached,
      people_serving: communityLedger.peopleServing,
      report_verified_hours: communityLedger.verifiedHours,
      resources_deployed_pkr: communityLedger.resourcesDeployedPkr,
      out_of_pocket_pkr: communityLedger.outOfPocketPkr,
      community_dividend_pkr: communityLedger.communityDividendPkr,
      dividend_hourly_rate_pkr: DIVIDEND_HOURLY_RATE_PKR,
      partner_organisations: communityLedger.partnerOrganisations,
      verified_projects_all_paths:
        verifiedByPath.community_service +
        verifiedByPath.course_project +
        verifiedByPath.fyp_thesis +
        verifiedByPath.startup_business,
      verified_by_path: verifiedByPath,
      cities_live: communityLedger.cities.length,
      sdgs_touched_by_reports: communityLedger.sdgsTouched,
      partners_come_back_pct: communityLedger.partnersComeBackPct,
      cities: communityLedger.cities,
      recent_activity: communityLedger.recentActivity,
      top_community_record: communityLedger.topCommunityRecord,
      sdgs: communityLedger.sdgs,
    };
  }

  /**
   * Approved Quick Community Work logs as ledger entries. Short activities with no project or
   * report, so they are added alongside verified reports, never matched against them (the
   * quick-work service already refuses time also claimed as structured attendance). A failure
   * here only drops quick work from the totals; it never takes the public stats down.
   */
  private async loadApprovedQuickWork(): Promise<QuickWorkLedgerEntry[]> {
    try {
      const logs = await this.quickWorkLogRepository.find({
        where: { status: 'approved' },
        relations: ['participants'],
      });
      if (!logs.length) return [];
      const leadIds = [...new Set(logs.map((l) => l.leadUserId))];
      const leads = await this.usersRepository.find({
        where: { id: In(leadIds) },
        select: ['id', 'city'],
      });
      const cityById = new Map(leads.map((u) => [u.id, u.city]));
      return logs
        .map((log) => quickWorkLedgerEntry(log, cityById.get(log.leadUserId)))
        .filter((entry) => !isTestListingTitle(entry.title));
    } catch (err) {
      this.logger.warn(
        `Quick-work totals skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Every CIEL PK-verified student report, without CIEL PK's own test listings: the one list the
   * record count, the average CII and the verified-project count all read.
   */
  private async loadVerifiedReportsLite(): Promise<VerifiedReportLite[]> {
    const rows = await this.studentReportsRepository.find({
      where: verifiedRecordWhere(),
      relations: { opportunity: true },
      select: {
        id: true,
        opportunityId: true,
        project_id: true,
        section11: true,
        ciiV45: true,
        ciiV45Lock: true,
        opportunity: { id: true, title: true },
      },
    });
    return rows.filter((r) => !isTestListingTitle(r.opportunity?.title));
  }

  private async countDistinctContributors(
    quickWork: QuickWorkLedgerEntry[],
  ): Promise<number> {
    const [participationRows, verifiedStudents] = await Promise.all([
      this.participationsRepository.find({
        where: {
          studentId: Not(IsNull()),
          status: In(CONTRIBUTOR_PARTICIPATION_STATUSES),
        },
        select: ['studentId'],
      }),
      this.usersRepository
        .createQueryBuilder('u')
        .select(['u.id'])
        .where('u.role = :role', { role: UserRole.STUDENT })
        .andWhere('u.status = :active', { active: 'active' })
        .andWhere('(u.profile_verified = true OR u.identity_verified = true)')
        .getMany(),
    ]);

    const ids = new Set<string>();
    for (const p of participationRows) {
      if (p.studentId) ids.add(p.studentId);
    }
    for (const u of verifiedStudents) {
      ids.add(u.id);
    }
    for (const q of quickWork) {
      for (const id of q.memberIds) ids.add(id);
    }
    return ids.size;
  }

  private async countStudentsEnrolled(): Promise<number> {
    return this.usersRepository.count({
      where: { role: UserRole.STUDENT },
    });
  }

  private async countApprovedUniversities(): Promise<number> {
    return this.organizationsRepository
      .createQueryBuilder('o')
      .where('LOWER(o.orgType) = :t', { t: 'university' })
      .andWhere('UPPER(o.verificationStatus) = :v', { v: 'APPROVED' })
      .andWhere('o.isBlocked = false')
      .getCount();
  }

  /** Same "verified" definition used throughout section1-analytics.service.ts — approvalStatus alone
   * is null for any row that predates the approval-request workflow (see AttendanceLog entity), so it
   * must never be treated as verified on its own; entryStatus is the field that actually defaults to
   * 'pending' and only flips to 'verified' once reviewed. */
  private async sumEngagementHours(
    quickWork: QuickWorkLedgerEntry[],
  ): Promise<number> {
    const row = await this.attendanceLogsRepository
      .createQueryBuilder('log')
      .select('COALESCE(SUM(log.sessionHours), 0)', 'total')
      .where(
        '(log.approvalStatus = :approved OR log.entryStatus = :verified)',
        {
          approved: 'approved',
          verified: 'verified',
        },
      )
      .getRawOne<{ total: string | number | null }>();

    const total =
      Number(row?.total ?? 0) + quickWork.reduce((a, q) => a + q.hours, 0);
    return Number.isFinite(total) ? Math.round(total) : 0;
  }

  /** Real, server-computed verified hours per (project, student) pair — same verified definition
   * as sumEngagementHours, batched across every report at once so the community-dividend ledger
   * doesn't run one query per report. Never trusts a report's own client-submitted
   * section1.metrics.total_verified_hours, which a report's own author controls.
   *
   * Grouped by student as well as project: an opportunity's attendance logs cover every
   * participant on it, so grouping by project alone would attribute the *whole* project's hours
   * to each verified report against it — inflating the total whenever more than one student
   * reports on the same opportunity (a very normal case). Matches the per-student scoping already
   * used in section1-analytics.service.ts's sumVerifiedHours(). */
  private async sumVerifiedHoursByProjectAndStudent(
    pairs: { projectId: string; studentId: string }[],
  ): Promise<Map<string, number>> {
    const byKey = new Map<string, number>();
    const uniquePairs = Array.from(
      new Map(
        pairs
          .filter((p) => p.projectId && p.studentId)
          .map((p) => [`${p.projectId}:${p.studentId}`, p] as const),
      ).values(),
    );
    if (uniquePairs.length === 0) return byKey;

    const projectIds = Array.from(new Set(uniquePairs.map((p) => p.projectId)));
    const studentIds = Array.from(new Set(uniquePairs.map((p) => p.studentId)));

    const rows = await this.attendanceLogsRepository
      .createQueryBuilder('log')
      .innerJoin('log.participant', 'part')
      .select('log.projectId', 'projectId')
      .addSelect('part.studentId', 'studentId')
      .addSelect('COALESCE(SUM(log.sessionHours), 0)', 'total')
      .where('log.projectId IN (:...projectIds)', { projectIds })
      .andWhere('part.studentId IN (:...studentIds)', { studentIds })
      .andWhere(
        `(log.approvalStatus = 'approved' OR log.entryStatus = 'verified')`,
      )
      .groupBy('log.projectId')
      .addGroupBy('part.studentId')
      .getRawMany<{
        projectId: string;
        studentId: string;
        total: string | number | null;
      }>();

    for (const row of rows) {
      const total = Number(row.total ?? 0);
      byKey.set(
        `${row.projectId}:${row.studentId}`,
        Number.isFinite(total) ? total : 0,
      );
    }
    return byKey;
  }

  /**
   * The public community-impact ledger (hero tiles + per-city map). Only student_reports carries
   * hours/PKR-resources/beneficiaries/city(via the reporting student)/partner(via its opportunity)
   * in any structured form — Course Project / FYP / Venture entries are academic-output records
   * with no hours/money/beneficiary fields, so they're deliberately excluded here (they still count
   * toward verified_projects_all_paths below, just not toward this ledger's numbers).
   *
   * Community dividend = Σ(verified person-hours) × dividend hourly rate + Σ(verified
   * out-of-pocket spending) — the formula the ledger tiles are built to show.
   */
  private async computeCommunityLedger(
    quickWork: QuickWorkLedgerEntry[] = [],
  ): Promise<{
    peopleServing: number;
    peopleReached: number;
    verifiedHours: number;
    resourcesDeployedPkr: number;
    outOfPocketPkr: number;
    communityDividendPkr: number;
    sdgsTouched: number;
    partnerOrganisations: number;
    partnersComeBackPct: number;
    cities: CityImpactStat[];
    recentActivity: RecentActivityItem[];
    sdgs: SdgImpactStat[];
    topCommunityRecord: TopCommunityRecord | null;
  }> {
    // CIEL PK's own end-to-end test listings ("… DO NOT APPLY …") are not impact.
    const reports = (
      await this.studentReportsRepository.find({
        where: verifiedRecordWhere(),
        relations: ['student', 'opportunity', 'opportunity.organization'],
      })
    ).filter((r) => !isTestListingTitle(r.opportunity?.title));
    const verifiedHoursByProjectStudent =
      await this.sumVerifiedHoursByProjectAndStudent(
        reports.map((r) => ({
          projectId: r.opportunityId || r.project_id,
          studentId: r.studentId,
        })),
      );

    const projectIds = [
      ...new Set(
        reports
          .map((r) => r.opportunityId || r.project_id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const participations = projectIds.length
      ? await this.participationsRepository.find({
          where: { projectId: In(projectIds) },
          select: ['id', 'projectId', 'studentId', 'email', 'status', 'teamId'],
        })
      : [];
    // The reporter's team on each project, and each team's seated members (pending / payment-
    // pending applicants and rejected rows never count as people serving).
    const teamOfReporter = new Map<string, string>();
    const servedByTeam = new Map<string, Set<string>>();
    for (const p of participations) {
      const teamId = String(p.teamId || '').trim();
      if (!teamId || !p.projectId) continue;
      if (p.studentId && String(p.status || '').toLowerCase() !== 'rejected') {
        teamOfReporter.set(`${p.projectId}:${p.studentId}`, teamId);
      }
      if (!isServedParticipationStatus(p.status)) continue;
      const key = servingMemberKey(p);
      if (!key) continue;
      const unitKey = reportingUnitKey({ projectId: p.projectId, teamId });
      let roster = servedByTeam.get(unitKey);
      if (!roster) {
        roster = new Set();
        servedByTeam.set(unitKey, roster);
      }
      roster.add(key);
    }

    /** One team (or one student) on one project: its totals are credited once, at their largest. */
    type ReportingUnit = {
      hours: number;
      beneficiaries: number;
      deployed: number;
      outOfPocket: number;
      membersHint: number;
      reporters: Set<string>;
      cityKey: string | null;
      sdgs: Set<number>;
    };
    const units = new Map<string, ReportingUnit>();

    const partnerKeys = new Set<string>();
    const addPartnerKey = (name: string) => {
      const key = normalizePartnerKey(name);
      if (key) partnerKeys.add(key);
    };
    const oppsByPartnerOrg = new Map<string, Set<string>>();
    const creditedSdgProjects = new Set<string>();
    const sdgSet = new Set<number>();
    let verifiedHours = 0;
    let peopleReachedLoose = 0;
    let resourcesDeployedLoose = 0;
    let outOfPocketLoose = 0;
    let peopleServingTotal = 0;

    type CityAccumulator = {
      peopleServing: number;
      peopleServed: number;
      verifiedHours: number;
      resourcesDeployedPkr: number;
      outOfPocketPkr: number;
      verifiedReports: number;
      sdgs: Set<number>;
      partners: Set<string>;
    };
    const cityAcc = new Map<string, CityAccumulator>();
    const cityAccFor = (cityKey: string): CityAccumulator => {
      let acc = cityAcc.get(cityKey);
      if (!acc) {
        acc = {
          peopleServing: 0,
          peopleServed: 0,
          verifiedHours: 0,
          resourcesDeployedPkr: 0,
          outOfPocketPkr: 0,
          verifiedReports: 0,
          sdgs: new Set(),
          partners: new Set(),
        };
        cityAcc.set(cityKey, acc);
      }
      return acc;
    };
    const activityCandidates: RecentActivityItem[] = [];
    let topCommunityRecord: TopCommunityRecord | null = null;

    type SdgAccumulator = {
      projects: number;
      attributedHours: number;
      peopleServed: number;
      cities: Set<string>;
      items: SdgProjectItem[];
    };
    const sdgAcc = new Map<number, SdgAccumulator>();
    const sdgAccFor = (goal: number): SdgAccumulator => {
      let acc = sdgAcc.get(goal);
      if (!acc) {
        acc = {
          projects: 0,
          attributedHours: 0,
          peopleServed: 0,
          cities: new Set(),
          items: [],
        };
        sdgAcc.set(goal, acc);
      }
      return acc;
    };

    for (const report of reports) {
      const projectId = report.opportunityId || report.project_id || '';
      const pairKey =
        report.studentId && projectId
          ? `${projectId}:${report.studentId}`
          : report.id
            ? `report:${report.id}`
            : '';
      const attendanceHours = pairKey
        ? verifiedHoursByProjectStudent.get(pairKey) || 0
        : 0;
      const reportHours = hoursFromReportSection1(report.section1);
      const pairHours = reportHours > 0 ? reportHours : attendanceHours;

      const beneficiaries = beneficiariesFromSection4(report.section4);
      const pkr = pkrFromResources(report.section6?.resources);
      const reportMembers = membersFromReportSection1(
        report.section1,
        report.studentId,
      );
      const unitKey = reportingUnitKey({
        projectId,
        teamId:
          projectId && report.studentId
            ? teamOfReporter.get(`${projectId}:${report.studentId}`)
            : null,
        studentId: report.studentId,
        reportId: report.id,
      });
      const cityKey = normalizeCityKey(report.student?.city);

      const reportSdgs = sdgsFromVerifiedReport({
        primary_sdg_goal: report.primary_sdg_goal,
        section3: report.section3,
        opportunity: report.opportunity
          ? {
              sdg: report.opportunity.sdg,
              sdg_info: report.opportunity.sdg_info,
            }
          : null,
      });
      for (const g of reportSdgs) sdgSet.add(g);

      if (unitKey) {
        let unit = units.get(unitKey);
        if (!unit) {
          unit = {
            hours: 0,
            beneficiaries: 0,
            deployed: 0,
            outOfPocket: 0,
            membersHint: 0,
            reporters: new Set(),
            cityKey: null,
            sdgs: new Set(),
          };
          units.set(unitKey, unit);
        }
        unit.hours = Math.max(unit.hours, pairHours);
        unit.beneficiaries = Math.max(unit.beneficiaries, beneficiaries);
        unit.deployed = Math.max(unit.deployed, pkr.deployed);
        unit.outOfPocket = Math.max(unit.outOfPocket, pkr.outOfPocket);
        unit.membersHint = Math.max(unit.membersHint, reportMembers);
        const reporterKey = servingMemberKey({
          studentId: report.studentId,
          id: report.id,
        });
        if (reporterKey) unit.reporters.add(reporterKey);
        if (!unit.cityKey && cityKey) unit.cityKey = cityKey;
        for (const g of reportSdgs) unit.sdgs.add(g);
      }

      // Opportunities with no named partner get an auto-created placeholder Organization row
      // (createPlaceholderOrganizationForStudentOpportunity, opportunities.service.ts) purely so
      // the record has an org to join against — its name ("Student opportunity — <title> —
      // <id8>") is an internal bookkeeping string, never a real partner, and must never be shown
      // as one on the public ledger/feed/city partner list.
      const org = report.opportunity?.organization;
      const partnerName =
        org && !isPlaceholderPartnerOrg(org) ? org.name : null;
      if (partnerName) {
        addPartnerKey(partnerName);
        if (org?.id && projectId) {
          let set = oppsByPartnerOrg.get(org.id);
          if (!set) {
            set = new Set();
            oppsByPartnerOrg.set(org.id, set);
          }
          set.add(projectId);
        }
      }
      for (const name of partnerNamesFromSection7(report.section7)) {
        addPartnerKey(name);
      }

      if (cityKey) {
        const acc = cityAccFor(cityKey);
        acc.verifiedReports += 1;
        for (const g of reportSdgs) acc.sdgs.add(g);
        if (partnerName) acc.partners.add(partnerName);
      }

      const geo = cityKey ? PAKISTAN_CITY_GEO[cityKey] : null;
      const verifiedAt =
        report.adminApprovedAt ?? report.partnerApprovedAt ?? report.updatedAt;
      const verifiedAtIso = (
        verifiedAt instanceof Date ? verifiedAt : new Date(verifiedAt)
      ).toISOString();
      activityCandidates.push({
        city: geo?.name ?? null,
        hours: Math.round(pairHours),
        beneficiaries,
        partnerName,
        verifiedAt: verifiedAtIso,
      });

      // Spotlight: the highest CII CIEL PK approved (locked), newest first on a tie.
      const lock = report.ciiV45Lock;
      const lockedCii =
        lock?.locked === true || (lock?.locked as unknown) === 'true'
          ? resolveScoringCii({
              section11: report.section11 as Record<string, unknown> | null,
              ciiV45: (report.ciiV45 ?? null) as never,
              ciiV45Lock: lock as never,
            })
          : null;
      const spotlightTitle = report.opportunity?.title?.trim();
      if (
        lockedCii != null &&
        spotlightTitle &&
        (!topCommunityRecord ||
          lockedCii > topCommunityRecord.cii ||
          (lockedCii === topCommunityRecord.cii &&
            verifiedAtIso > topCommunityRecord.verifiedAt))
      ) {
        topCommunityRecord = {
          title: spotlightTitle,
          city: geo?.name ?? null,
          sdgs: [...reportSdgs].sort((a, b) => a - b),
          cii: lockedCii,
          badge:
            pickCiiV45DisplayBadge(report.ciiV45, lock as never)?.name ?? null,
          verifiedAt: verifiedAtIso,
        };
      }

      for (const g of reportSdgs) {
        const sAcc = sdgAccFor(g);
        const sdgProjectKey = `${g}:${projectId || pairKey}`;
        if (creditPairOnce(sdgProjectKey, creditedSdgProjects)) {
          sAcc.projects += 1;
          sAcc.items.push({
            title: report.opportunity?.title || 'Community Service record',
            city: geo?.name ?? null,
            path: 'Community Service',
            verifiedAt: verifiedAtIso,
          });
        }
        if (cityKey) sAcc.cities.add(cityKey);
      }
    }

    // Each reporting unit once: its own totals, and the people actually seated on that team.
    for (const [unitKey, unit] of units) {
      const roster = new Set([
        ...(servedByTeam.get(unitKey) ?? []),
        ...unit.reporters,
      ]);
      const serving = Math.max(roster.size, unit.membersHint, 1);
      verifiedHours += unit.hours;
      peopleReachedLoose += unit.beneficiaries;
      resourcesDeployedLoose += unit.deployed;
      outOfPocketLoose += unit.outOfPocket;
      peopleServingTotal += serving;
      if (unit.cityKey) {
        const acc = cityAccFor(unit.cityKey);
        acc.verifiedHours += unit.hours;
        acc.peopleServed += unit.beneficiaries;
        acc.resourcesDeployedPkr += unit.deployed;
        acc.outOfPocketPkr += unit.outOfPocket;
        acc.peopleServing += serving;
      }
      for (const g of unit.sdgs) {
        const sAcc = sdgAccFor(g);
        sAcc.peopleServed += unit.beneficiaries;
        sAcc.attributedHours += unit.hours;
      }
    }

    // Approved Quick Community Work: each log adds its own person-hours, people, SDG, partners
    // and city exactly once (there is no project or report to de-duplicate against).
    for (const q of quickWork) {
      verifiedHours += q.hours;
      peopleReachedLoose += q.peopleReached;
      peopleServingTotal += q.memberIds.length;
      for (const name of q.partners) addPartnerKey(name);
      if (q.sdg) sdgSet.add(q.sdg);
      const geo = q.cityKey ? PAKISTAN_CITY_GEO[q.cityKey] : null;
      if (q.cityKey) {
        const acc = cityAccFor(q.cityKey);
        acc.verifiedHours += q.hours;
        acc.peopleServed += q.peopleReached;
        acc.peopleServing += q.memberIds.length;
        acc.verifiedReports += 1;
        if (q.sdg) acc.sdgs.add(q.sdg);
        for (const name of q.partners) acc.partners.add(name);
      }
      activityCandidates.push({
        city: geo?.name ?? null,
        hours: Math.round(q.hours),
        beneficiaries: q.peopleReached,
        partnerName: q.partners[0] ?? null,
        verifiedAt: q.verifiedAt,
      });
      if (q.sdg) {
        const sAcc = sdgAccFor(q.sdg);
        sAcc.projects += 1;
        sAcc.attributedHours += q.hours;
        sAcc.peopleServed += q.peopleReached;
        if (q.cityKey) sAcc.cities.add(q.cityKey);
        sAcc.items.push({
          title: q.title,
          city: geo?.name ?? null,
          path: QUICK_WORK_LEDGER_PATH,
          verifiedAt: q.verifiedAt,
        });
      }
    }

    const peopleServing = peopleServingTotal;
    const peopleReached = peopleReachedLoose;
    const resourcesDeployedPkr = resourcesDeployedLoose;
    const outOfPocketPkr = outOfPocketLoose;

    // sessionHours is a decimal column, so raw sums carry fractional cents' worth of hours. Round
    // hours and out-of-pocket PKR ONCE and derive the dividend from those same rounded figures —
    // otherwise the displayed "<hours> hrs × PKR <rate> + PKR <out-of-pocket>" caption never
    // quite multiplies out to the headline dividend number shown next to it.
    const cities: CityImpactStat[] = [...cityAcc.entries()]
      .map(([key, acc]) => {
        const geo = PAKISTAN_CITY_GEO[key];
        const roundedHours = Math.round(acc.verifiedHours);
        const roundedOutOfPocketPkr = Math.round(acc.outOfPocketPkr);
        return {
          id: key,
          name: geo.name,
          province: geo.province,
          lat: geo.lat,
          lon: geo.lon,
          peopleServing: acc.peopleServing,
          peopleServed: acc.peopleServed,
          verifiedHours: roundedHours,
          resourcesDeployedPkr: Math.round(acc.resourcesDeployedPkr),
          outOfPocketPkr: roundedOutOfPocketPkr,
          communityDividendPkr: communityDividendPkr(
            roundedHours,
            roundedOutOfPocketPkr,
          ),
          verifiedReports: acc.verifiedReports,
          sdgs: [...acc.sdgs].sort((a, b) => a - b),
          partners: dedupePartnerNames(acc.partners),
        };
      })
      .sort((a, b) => b.peopleServing - a.peopleServing);

    const roundedVerifiedHours = Math.round(verifiedHours);
    const roundedOutOfPocketPkr = Math.round(outOfPocketPkr);
    const returningPartners = [...oppsByPartnerOrg.values()].filter(
      (s) => s.size >= 2,
    ).length;
    const partnersComeBackPct = oppsByPartnerOrg.size
      ? Math.round((returningPartners / oppsByPartnerOrg.size) * 100)
      : 0;

    return {
      peopleServing,
      peopleReached,
      verifiedHours: roundedVerifiedHours,
      resourcesDeployedPkr: Math.round(resourcesDeployedPkr),
      outOfPocketPkr: roundedOutOfPocketPkr,
      communityDividendPkr: communityDividendPkr(
        roundedVerifiedHours,
        roundedOutOfPocketPkr,
      ),
      sdgsTouched: sdgSet.size,
      partnerOrganisations: partnerKeys.size,
      partnersComeBackPct,
      cities,
      recentActivity: activityCandidates
        .sort(
          (a, b) =>
            new Date(b.verifiedAt).getTime() - new Date(a.verifiedAt).getTime(),
        )
        .slice(0, 6),
      sdgs: [...sdgAcc.entries()]
        .map(([number, acc]) => ({
          number,
          projects: acc.projects,
          attributedHours: Math.round(acc.attributedHours),
          peopleServed: acc.peopleServed,
          cities: acc.cities.size,
          items: acc.items
            .sort(
              (a, b) =>
                new Date(b.verifiedAt).getTime() -
                new Date(a.verifiedAt).getTime(),
            )
            .slice(0, 12),
        }))
        .sort((a, b) => a.number - b.number),
      topCommunityRecord,
    };
  }

  /** Unique community-service opportunities with at least one verified/paid report. */
  private countVerifiedCommunityServiceProjects(
    rows: VerifiedReportLite[],
  ): number {
    const ids = new Set<string>();
    for (const r of rows) {
      ids.add(r.opportunityId || r.project_id || r.id);
    }
    return ids.size;
  }

  /** "Verified projects" spans all four paths — unlike computeCommunityLedger, this only needs a
   * count per entity's own established "verified" definition (see each path's own service). */
  private async countVerifiedByPath(
    quickWork: QuickWorkLedgerEntry[],
    verifiedReports: VerifiedReportLite[],
  ): Promise<PlatformStatsPayload['verified_by_path']> {
    const communityService =
      this.countVerifiedCommunityServiceProjects(verifiedReports);
    const [courseProject, fypThesis, ventures] = await Promise.all([
      this.courseProjectRepository.count({
        where: { status: 'submitted', facultyApprovalStatus: 'approved' },
      }),
      this.fypRepository.count({
        where: { status: 'submitted', supervisorApprovalStatus: 'approved' },
      }),
      this.ventureRepository.find(),
    ]);
    return {
      community_service: communityService + quickWork.length,
      course_project: courseProject,
      fyp_thesis: fypThesis,
      startup_business: ventures.filter(
        (v) => computeVentureGates(v).showcaseOk,
      ).length,
    };
  }
}
