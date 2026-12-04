import { NotFoundException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { StudentsService } from './students.service';
import { ReportPartnerApprovalSettingsService } from '../reports/report-partner-approval-settings.service';
import { User } from '../users/entities/user.entity';
import { Opportunity } from '../opportunities/entities/opportunity.entity';
import { Timesheet } from '../timesheets/entities/timesheet.entity';
import { Participation } from '../engagement/entities/participant.entity';
import { StudentReport } from '../reports/entities/student-report.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { Otp } from './entities/otp.entity';
import { UsersService } from '../users/users.service';
import { MailService } from '../mail/mail.service';
import { EngagementService } from '../engagement/engagement.service';
import { OpportunityWorkflowService } from '../opportunities/opportunity-workflow.service';
import { OpportunitiesService } from '../opportunities/opportunities.service';
import { OpportunityApplicationsService } from '../opportunities/opportunity-applications.service';
import { StudentReportsService } from '../reports/student-reports.service';
import { CreateOpportunityDto } from '../opportunities/dto/create-opportunity.dto';
import { ApplyOpportunityDto } from './dto/apply-opportunity.dto';

/** Partial mock object stood in for a constructor dependency. */
const mockDep = <T>(mock: object = {}): T => mock as T;
/** Loose edit payload for updateStudentOpportunity (tests exercise untyped JSON columns). */
const asEditDto = (dto: Record<string, unknown>) =>
  dto as Partial<CreateOpportunityDto>;

const makeService = (overrides: Record<string, unknown> = {}) => {
  const repositories: Record<string, unknown> = {
    usersRepository: {},
    opportunitiesRepository: {},
    timesheetsRepository: { find: jest.fn().mockResolvedValue([]) },
    participantRepository: { find: jest.fn().mockResolvedValue([]) },
    studentReportsRepository: { find: jest.fn().mockResolvedValue([]) },
    orgRepository: {},
    otpRepository: {},
    usersService: {},
    mailService: {},
    engagementService: {},
    opportunityWorkflow: {},
    opportunitiesService: {},
    opportunityApplicationsService: {},
    studentReportsService: {
      getMergedReportsForParticipant: jest.fn().mockResolvedValue([]),
    },
    reportPartnerApprovalSettings: {
      reportRequiresPartnerApprovalSync: jest
        .fn()
        .mockImplementation(
          (report: { opportunity?: { requiresPartnerApproval?: boolean } }) =>
            Boolean(report?.opportunity?.requiresPartnerApproval),
        ),
      isEnabledCached: jest.fn().mockReturnValue(true),
    },
    ...overrides,
  };

  return new StudentsService(
    repositories.usersRepository as Repository<User>,
    repositories.opportunitiesRepository as Repository<Opportunity>,
    repositories.timesheetsRepository as Repository<Timesheet>,
    repositories.participantRepository as Repository<Participation>,
    repositories.studentReportsRepository as Repository<StudentReport>,
    repositories.orgRepository as Repository<Organization>,
    repositories.otpRepository as Repository<Otp>,
    repositories.usersService as UsersService,
    repositories.mailService as MailService,
    repositories.engagementService as EngagementService,
    repositories.opportunityWorkflow as OpportunityWorkflowService,
    repositories.opportunitiesService as OpportunitiesService,
    repositories.opportunityApplicationsService as OpportunityApplicationsService,
    repositories.studentReportsService as StudentReportsService,
    repositories.reportPartnerApprovalSettings as ReportPartnerApprovalSettingsService,
  );
};

describe('StudentsService impact history', () => {
  it('includes an approved student-created opportunity in the student browse listing', async () => {
    const opportunities = [
      {
        id: 'opp-team-1',
        isStudentCreated: true,
        status: 'active',
        admin_approved: true,
        workflowStage: 'live',
        types: [],
        organization: null,
        timeline: {},
        objectives: {},
      },
      {
        id: 'opp-normal-1',
        isStudentCreated: false,
        status: 'active',
        admin_approved: true,
        workflowStage: 'live',
        types: [],
        organization: null,
        timeline: {},
        objectives: {},
      },
    ];
    const service = makeService({
      opportunitiesRepository: {
        find: jest.fn().mockResolvedValue(opportunities),
      },
      participantRepository: {
        find: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      opportunityApplicationsService: {
        mapCurrentApplicationsForOpportunities: jest
          .fn()
          .mockResolvedValue(new Map()),
        resolveStudentJoinOverlay: jest.fn().mockResolvedValue({
          applicationStatus: null,
          hasApplied: false,
          app: null,
        }),
        countSeatsInFlight: jest.fn().mockResolvedValue(0),
      },
      opportunitiesService: {
        getFacultyOrgFallback: jest.fn().mockResolvedValue(null),
      },
    });

    const result = await service.getOpportunities({}, 'user-1');

    expect(result.data.map((o) => o.id)).toEqual([
      'opp-team-1',
      'opp-normal-1',
    ]);
    expect(result.path_counts).toEqual({
      all: 2,
      community_service: 2,
      coursework: 0,
      fyp: 0,
      startup: 0,
    });
    expect(result.data[0].path_key).toBe('community_service');
    expect(result.data[0].path_label).toBe('Community Service');
    expect(result.data[0].created_by_role).toBe('student');
    expect(result.data[1].created_by_role).toBeNull();
  });

  it('omits Super Admin-hidden opportunities from the student browse listing', async () => {
    const opportunities = [
      {
        id: 'opp-visible',
        isStudentCreated: false,
        status: 'active',
        admin_approved: true,
        workflowStage: 'live',
        types: [],
        organization: null,
        timeline: {},
        objectives: {},
      },
      {
        id: 'opp-hidden',
        isStudentCreated: false,
        status: 'active',
        admin_approved: true,
        workflowStage: 'live',
        admin_hidden: true,
        types: [],
        organization: null,
        timeline: {},
        objectives: {},
      },
    ];
    const service = makeService({
      opportunitiesRepository: {
        find: jest.fn().mockResolvedValue(opportunities),
      },
      participantRepository: {
        find: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      opportunityApplicationsService: {
        mapCurrentApplicationsForOpportunities: jest
          .fn()
          .mockResolvedValue(new Map()),
        resolveStudentJoinOverlay: jest.fn().mockResolvedValue({
          applicationStatus: null,
          hasApplied: false,
          app: null,
        }),
        countSeatsInFlight: jest.fn().mockResolvedValue(0),
      },
      opportunitiesService: {
        getFacultyOrgFallback: jest.fn().mockResolvedValue(null),
      },
    });

    const result = await service.getOpportunities({}, 'user-1');
    expect(result.data.map((o) => o.id)).toEqual(['opp-visible']);
  });

  it('getOpportunityById: a stranger gets 404 on a hidden opportunity, but an already-applied student still sees it', async () => {
    const hidden = {
      id: 'opp-hidden',
      isStudentCreated: false,
      status: 'active',
      admin_approved: true,
      workflowStage: 'live',
      admin_hidden: true,
      types: [],
      organization: null,
      timeline: {},
      objectives: {},
    };

    const strangerService = makeService({
      opportunitiesRepository: { findOne: jest.fn().mockResolvedValue(hidden) },
      participantRepository: {
        findOne: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
      },
      opportunityApplicationsService: {
        resolveStudentJoinOverlay: jest.fn().mockResolvedValue({
          applicationStatus: null,
          applicationStage: null,
          applicationInternalStatus: null,
          hasApplied: false,
        }),
        countSeatsInFlight: jest.fn().mockResolvedValue(0),
      },
    });
    await expect(
      strangerService.getOpportunityById('opp-hidden', 'stranger-user'),
    ).rejects.toBeInstanceOf(NotFoundException);

    const enrolledService = makeService({
      opportunitiesRepository: { findOne: jest.fn().mockResolvedValue(hidden) },
      participantRepository: {
        findOne: jest.fn().mockResolvedValue({
          studentId: 'enrolled-user',
          projectId: 'opp-hidden',
        }),
        count: jest.fn().mockResolvedValue(0),
      },
      opportunityApplicationsService: {
        resolveStudentJoinOverlay: jest.fn().mockResolvedValue({
          applicationStatus: 'accepted',
          applicationStage: null,
          applicationInternalStatus: null,
          hasApplied: true,
        }),
        countSeatsInFlight: jest.fn().mockResolvedValue(0),
      },
    });
    const result = await enrolledService.getOpportunityById(
      'opp-hidden',
      'enrolled-user',
    );
    expect(result.success).toBe(true);
    expect(result.data.id).toBe('opp-hidden');
  });

  describe('getOpportunityById: partner organisation contact', () => {
    const liveRow = {
      id: 'opp-partner-1',
      isStudentCreated: false,
      facultyId: null,
      organizationId: 'org-1',
      creatorId: 'creator-1',
      status: 'active',
      admin_approved: true,
      workflowStage: 'live',
      types: [],
      organization: { name: 'Green Pakistan Trust' },
      timeline: {},
      objectives: {},
      executing_organization: {
        name: 'Green Pakistan Trust',
        official_email: 'info@greenpk.org',
      },
      supervision: {
        role: 'Executing organization — official contact',
        whatsapp_e164: '+923001234567',
      },
    };
    const build = (row: Record<string, unknown>, role: string) =>
      makeService({
        opportunitiesRepository: { findOne: jest.fn().mockResolvedValue(row) },
        usersRepository: {
          findOne: jest.fn().mockResolvedValue({
            id: 'creator-1',
            email: 'owner@ngo.org',
            phone: null,
            role,
          }),
        },
        participantRepository: {
          findOne: jest.fn().mockResolvedValue(null),
          count: jest.fn().mockResolvedValue(0),
        },
        opportunityApplicationsService: {
          resolveStudentJoinOverlay: jest.fn().mockResolvedValue({
            applicationStatus: null,
            applicationStage: null,
            applicationInternalStatus: null,
            hasApplied: false,
          }),
          countSeatsInFlight: jest.fn().mockResolvedValue(0),
        },
      });

    it('attaches the organisation email + WhatsApp for a signed-in student', async () => {
      const result = await build(liveRow, 'partner').getOpportunityById(
        'opp-partner-1',
        'student-1',
      );
      expect(result.data.partner_contact).toEqual({
        organization_name: 'Green Pakistan Trust',
        email: 'info@greenpk.org',
        whatsapp: '+923001234567',
      });
    });

    it('attaches nothing without a signed-in user, for student-created or faculty-created listings', async () => {
      expect(
        (await build(liveRow, 'partner').getOpportunityById('opp-partner-1'))
          .data.partner_contact,
      ).toBeNull();
      expect(
        (
          await build(
            { ...liveRow, isStudentCreated: true, organizationId: null },
            'student',
          ).getOpportunityById('opp-partner-1', 'student-1')
        ).data.partner_contact,
      ).toBeNull();
      expect(
        (
          await build(
            { ...liveRow, facultyId: 'fac-1', organizationId: null },
            'faculty',
          ).getOpportunityById('opp-partner-1', 'student-1')
        ).data.partner_contact,
      ).toBeNull();
    });
  });

  it('attributes a faculty-created opportunity (no Organization row) to the faculty institution instead of "Unknown"', async () => {
    const opportunities = [
      {
        id: 'opp-faculty-1',
        isStudentCreated: false,
        facultyId: 'faculty-1',
        organizationId: null,
        status: 'active',
        admin_approved: true,
        workflowStage: 'live',
        types: [],
        organization: null,
        timeline: {},
        objectives: {},
      },
    ];
    const service = makeService({
      opportunitiesRepository: {
        find: jest.fn().mockResolvedValue(opportunities),
      },
      participantRepository: {
        find: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      opportunityApplicationsService: {
        mapCurrentApplicationsForOpportunities: jest
          .fn()
          .mockResolvedValue(new Map()),
        resolveStudentJoinOverlay: jest.fn().mockResolvedValue({
          applicationStatus: null,
          hasApplied: false,
          app: null,
        }),
        countSeatsInFlight: jest.fn().mockResolvedValue(0),
      },
      opportunitiesService: {
        getFacultyOrgFallback: jest.fn().mockResolvedValue({
          id: null,
          name: 'Acme University',
          logo_url: null,
        }),
      },
    });

    const result = await service.getOpportunities({}, 'user-1');

    expect(result.data[0].organization).toBe('Acme University');
    expect(result.data[0].organization_name).toBe('Acme University');
    expect(result.data[0].created_by_role).toBe('faculty');
  });

  it('uses approved report hours when no verified timesheet exists', async () => {
    const now = new Date();
    const queryBuilder = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
    };
    const service = makeService({
      studentReportsRepository: {
        find: jest.fn().mockResolvedValue([
          {
            id: 'report-1',
            studentId: 'student-1',
            opportunityId: 'project-1',
            status: 'verified',
            partner_status: 'approved',
            admin_status: 'approved',
            submission_date: now,
            createdAt: now,
            section1: { metrics: { total_verified_hours: 12 } },
            section11: { ai_generated_impact_score: 88 },
          },
        ]),
        createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
      },
    });

    const result = await service.getImpactHistory('student-1', 'student');

    expect(result.data.total_hours).toBe(12);
    expect(result.data.pending_hours).toBe(0);
    expect(result.data.total_logged_hours).toBe(12);
    expect(result.data.hours_this_month).toBe(12);
    expect(result.data.projects_completed).toBe(1);
    expect(result.data.impact_score).toBe(88);
    expect(result.data.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'report-1',
          hours: 12,
          record_type: 'cii_report',
          status: 'certified',
          cii_score: 88,
        }),
      ]),
    );
  });

  it('uses the v4.5 flashcard CII on impact history, not only legacy section11', async () => {
    const now = new Date();
    const queryBuilder = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
    };
    const service = makeService({
      studentReportsRepository: {
        find: jest.fn().mockResolvedValue([
          {
            id: 'report-v45',
            studentId: 'student-1',
            opportunityId: 'project-1',
            status: 'verified',
            partner_status: 'approved',
            admin_status: 'approved',
            submission_date: now,
            createdAt: now,
            section1: { metrics: { total_verified_hours: 12 } },
            section11: { ai_generated_impact_score: 40 },
            ciiV45: { diagnosticCII: 57.9, aiReportScore: 57.9 },
            ciiV45Lock: { locked: false },
          },
        ]),
        createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
      },
    });

    const result = await service.getImpactHistory('student-1', 'student');

    expect(result.data.impact_score).toBe(58);
    expect(result.data.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'report-v45', cii_score: 58 }),
      ]),
    );
  });

  it('treats admin-approved reports without partner approval requirement as certified', async () => {
    const now = new Date();
    const service = makeService({
      studentReportsRepository: {
        find: jest.fn().mockResolvedValue([
          {
            id: 'report-admin-approved',
            studentId: 'student-1',
            opportunityId: 'project-admin-approved',
            status: 'submitted',
            partner_status: 'pending',
            admin_status: 'approved',
            submission_date: now,
            createdAt: now,
            opportunity: { requiresPartnerApproval: false },
            section1: { metrics: { total_verified_hours: 118.2 } },
          },
        ]),
      },
    });

    const result = await service.getImpactHistory('student-1', 'student');

    expect(result.data.total_hours).toBe(118.2);
    expect(result.data.pending_hours).toBe(0);
    expect(result.data.projects_completed).toBe(1);
    expect(result.data.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'report-admin-approved',
          hours: 118.2,
          status: 'certified',
        }),
      ]),
    );
  });

  it('certified hours: an approved-only stored count lower than the logged hours does not win', async () => {
    const now = new Date();
    const logs = Array.from({ length: 20 }, (_, i) => ({
      hours: 4,
      approval_status: i < 12 ? 'approved' : 'pending',
    }));
    const service = makeService({
      studentReportsRepository: {
        find: jest.fn().mockResolvedValue([
          {
            id: 'report-binit',
            studentId: 'student-1',
            opportunityId: 'project-binit',
            status: 'submitted',
            partner_status: 'pending',
            admin_status: 'approved',
            submission_date: now,
            createdAt: now,
            opportunity: { requiresPartnerApproval: false },
            section1: {
              metrics: { total_verified_hours: 48 },
              attendance_logs: logs,
            },
          },
        ]),
      },
    });

    const result = await service.getImpactHistory('student-1', 'student');

    expect(result.data.total_hours).toBe(80);
  });

  it('uses under-review report hours as pending when no pending timesheet exists', async () => {
    const now = new Date();
    const service = makeService({
      studentReportsRepository: {
        find: jest.fn().mockResolvedValue([
          {
            id: 'report-2',
            studentId: 'student-1',
            project_id: 'project-2',
            status: 'submitted',
            partner_status: 'pending',
            admin_status: 'pending',
            submission_date: now,
            createdAt: now,
            section1: {
              attendance_logs: [{ hours: '3.5 hours' }, { hours: 2 }],
            },
          },
        ]),
      },
    });

    const result = await service.getImpactHistory('student-1', 'student');

    expect(result.data.total_hours).toBe(0);
    expect(result.data.pending_hours).toBe(5.5);
    expect(result.data.total_logged_hours).toBe(5.5);
    expect(result.data.pending_hours_this_month).toBe(5.5);
    expect(result.data.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'report-2',
          hours: 5.5,
          project_id: 'project-2',
          status: 'under_review',
        }),
      ]),
    );
  });
});

describe('StudentsService getDashboard analytics', () => {
  it('exposes student_analytics and per-project fields including team_size', async () => {
    const createdAt = new Date('2025-01-15T12:00:00Z');
    const participantFind = jest
      .fn()
      .mockImplementation((opts: { select?: string[] }) => {
        if (opts?.select) {
          return Promise.resolve([
            {
              id: 'self-p',
              projectId: 'proj-1',
              teamId: 'team-a',
              applicationId: null,
              participationMode: 'team',
            },
            {
              id: 'mate-1',
              projectId: 'proj-1',
              teamId: 'team-a',
              applicationId: null,
              participationMode: 'team',
            },
            {
              id: 'mate-2',
              projectId: 'proj-1',
              teamId: 'team-a',
              applicationId: null,
              participationMode: 'team',
            },
          ]);
        }
        return Promise.resolve([
          {
            projectId: 'proj-1',
            createdAt,
            status: 'approved',
            participationMode: 'team',
            teamId: 'team-a',
            applicationId: null,
            academicIntegrationType: 'Course-Linked',
            id: 'self-p',
            project: {
              title: 'Community Lab',
              sdg_info: { sdg_id: '4' },
              timeline: { expected_hours: 40 },
              requiredHours: 16,
            },
          },
        ]);
      });

    const service = new StudentsService(
      mockDep<Repository<User>>({
        findOne: jest.fn().mockResolvedValue({
          id: 'student-1',
          name: 'Ada',
          email: 'ada@test.edu',
          phone: '0300',
          city: 'Lahore',
          university: 'UET',
          department: 'CS',
          requires_cnic: false,
          requires_profile_verification: false,
          profile_verified: true,
          identity_verified: true,
        }),
      }),
      mockDep<Repository<Opportunity>>(),
      mockDep<Repository<Timesheet>>({
        find: jest.fn().mockResolvedValue([]),
      }),
      mockDep<Repository<Participation>>({
        count: jest.fn().mockResolvedValue(0),
        find: participantFind,
      }),
      mockDep<Repository<StudentReport>>({
        find: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      }),
      mockDep<Repository<Organization>>(),
      mockDep<Repository<Otp>>(),
      mockDep<UsersService>(),
      mockDep<MailService>(),
      mockDep<EngagementService>(),
      mockDep<OpportunityWorkflowService>(),
      mockDep<OpportunitiesService>(),
      mockDep<OpportunityApplicationsService>(),
      mockDep<StudentReportsService>({
        getMergedReportsForParticipant: jest.fn().mockResolvedValue([]),
      }),
      mockDep<ReportPartnerApprovalSettingsService>(),
    );

    const result = await service.getDashboard('student-1');

    expect(result.data.student_analytics).toEqual({
      profile_completion_percent: 100,
      completed_required_fields: 6,
      total_required_fields: 6,
      verified: true,
    });

    expect(result.data.activeProjects[0]).toEqual(
      expect.objectContaining({
        id: 'proj-1',
        required_hours_per_student: 40,
        participation_type: 'team',
        academic_integration_type: 'Course-Linked',
        team_size: 3,
      }),
    );
  });

  it('falls back to opportunity.requiredHours when timeline expected_hours is absent', async () => {
    const participantFind = jest
      .fn()
      .mockImplementation((opts: { select?: string[] }) => {
        if (opts?.select) {
          return Promise.resolve([]);
        }
        return Promise.resolve([
          {
            projectId: 'proj-2',
            createdAt: new Date(),
            status: 'approved',
            participationMode: 'individual',
            teamId: null,
            applicationId: null,
            academicIntegrationType: null,
            id: 'solo-p',
            project: {
              title: 'Solo',
              sdg_info: {},
              timeline: {},
              requiredHours: 24,
            },
          },
        ]);
      });

    const service = new StudentsService(
      mockDep<Repository<User>>({
        findOne: jest.fn().mockResolvedValue({
          id: 'student-1',
          name: 'Bob',
          email: 'bob@test.edu',
          phone: '1',
          city: 'c',
          university: 'u',
          department: 'd',
          requires_cnic: false,
          requires_profile_verification: false,
          profile_verified: false,
          identity_verified: false,
        }),
      }),
      mockDep<Repository<Opportunity>>(),
      mockDep<Repository<Timesheet>>({
        find: jest.fn().mockResolvedValue([]),
      }),
      mockDep<Repository<Participation>>({
        count: jest.fn().mockResolvedValue(0),
        find: participantFind,
      }),
      mockDep<Repository<StudentReport>>({
        find: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      }),
      mockDep<Repository<Organization>>(),
      mockDep<Repository<Otp>>(),
      mockDep<UsersService>(),
      mockDep<MailService>(),
      mockDep<EngagementService>(),
      mockDep<OpportunityWorkflowService>(),
      mockDep<OpportunitiesService>(),
      mockDep<OpportunityApplicationsService>(),
      mockDep<StudentReportsService>({
        getMergedReportsForParticipant: jest.fn().mockResolvedValue([]),
      }),
      mockDep<ReportPartnerApprovalSettingsService>(),
    );

    const result = await service.getDashboard('student-1');
    expect(result.data.student_analytics?.verified).toBe(false);
    expect(result.data.activeProjects[0]?.required_hours_per_student).toBe(24);
    expect(result.data.activeProjects[0]?.team_size).toBe(1);
  });
});

describe('StudentsService — a teammate seat saved by email reaches the teammate account', () => {
  const makeListingService = () => {
    const linkOrphanParticipationsByEmail = jest.fn().mockResolvedValue(1);
    const participantFind = jest.fn().mockResolvedValue([]);
    const service = makeService({
      usersRepository: {
        findOne: jest
          .fn()
          .mockResolvedValue({ id: 'student-1', email: 'Zubair@Example.com' }),
      },
      opportunitiesRepository: { find: jest.fn().mockResolvedValue([]) },
      participantRepository: {
        find: participantFind,
        count: jest.fn().mockResolvedValue(0),
      },
      engagementService: { linkOrphanParticipationsByEmail },
      opportunityApplicationsService: {
        findNonWithdrawnApplicationsForStudent: jest.fn().mockResolvedValue([]),
      },
    });
    return { service, linkOrphanParticipationsByEmail, participantFind };
  };

  it('getStudentProjects claims email-only seats for the signed-in account before listing', async () => {
    const { service, linkOrphanParticipationsByEmail, participantFind } =
      makeListingService();
    await service.getStudentProjects('student-1');
    expect(linkOrphanParticipationsByEmail).toHaveBeenCalledWith(
      'student-1',
      'Zubair@Example.com',
    );
    expect(
      linkOrphanParticipationsByEmail.mock.invocationCallOrder[0],
    ).toBeLessThan(participantFind.mock.invocationCallOrder[0]);
  });

  it('getDashboard claims them too (an already-signed-in teammate does not need to log out and in)', async () => {
    const { service, linkOrphanParticipationsByEmail, participantFind } =
      makeListingService();
    await service.getDashboard('student-1');
    expect(linkOrphanParticipationsByEmail).toHaveBeenCalledWith(
      'student-1',
      'Zubair@Example.com',
    );
    expect(
      linkOrphanParticipationsByEmail.mock.invocationCallOrder[0],
    ).toBeLessThan(participantFind.mock.invocationCallOrder[0]);
  });

  it('a failing claim never takes the listing down', async () => {
    const { service, linkOrphanParticipationsByEmail } = makeListingService();
    linkOrphanParticipationsByEmail.mockRejectedValue(new Error('db down'));
    await expect(service.getStudentProjects('student-1')).resolves.toEqual({
      success: true,
      data: [],
    });
  });
});

describe('StudentsService.sendTeamMemberOtp', () => {
  const makeOtpService = (
    existingSeat: { id: string; isTeamLead: boolean } | null,
  ) => {
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(existingSeat),
    };
    return makeService({
      participantRepository: {
        find: jest.fn().mockResolvedValue([]),
        createQueryBuilder: jest.fn().mockReturnValue(qb),
      },
      otpRepository: {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation((row: unknown) => row),
        save: jest.fn().mockImplementation((row: unknown) => row),
      },
      mailService: {
        sendTeamMemberOtp: jest.fn().mockResolvedValue(undefined),
      },
    });
  };

  it('rejects OTP when the email belongs to the team lead on the project', async () => {
    const service = makeOtpService({ id: 'lead-1', isTeamLead: true });
    await expect(
      service.sendTeamMemberOtp('lead@test.edu', 'proj-1', true),
    ).rejects.toThrow(/already used by the team lead/);
  });

  it('rejects OTP when the email is already a teammate on the project', async () => {
    const service = makeOtpService({ id: 'member-1', isTeamLead: false });
    await expect(
      service.sendTeamMemberOtp('member@test.edu', 'proj-1', true),
    ).rejects.toThrow(/already on this team/);
  });

  it('sends OTP when the email is not already on the project', async () => {
    const service = makeOtpService(null);
    const result = await service.sendTeamMemberOtp(
      'new@test.edu',
      'proj-1',
      true,
    );
    expect(result).toEqual({
      success: true,
      message: 'OTP sent successfully',
    });
  });

  it('does not send a second OTP email while the previous code is still fresh', async () => {
    const sendTeamMemberOtp = jest.fn().mockResolvedValue(undefined);
    const service = makeService({
      participantRepository: { find: jest.fn().mockResolvedValue([]) },
      otpRepository: {
        findOne: jest.fn().mockResolvedValue({
          email: 'new@test.edu',
          otp: '111111',
          expiresAt: new Date(Date.now() + 9 * 60 * 1000),
        }),
        create: jest.fn().mockImplementation((row: unknown) => row),
        save: jest.fn().mockImplementation((row: unknown) => row),
      },
      mailService: { sendTeamMemberOtp },
    });
    const result = await service.sendTeamMemberOtp('new@test.edu');
    expect(result).toEqual({ success: true, message: 'OTP sent successfully' });
    expect(sendTeamMemberOtp).not.toHaveBeenCalled();
  });

  describe('report-stage teammate add requires a registered CIEL account', () => {
    const makeAccountService = (account: { id: string } | null) => {
      const seatQb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      };
      const userQb = {
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(account),
      };
      const sendTeamMemberOtp = jest.fn().mockResolvedValue(undefined);
      const service = makeService({
        usersRepository: {
          createQueryBuilder: jest.fn().mockReturnValue(userQb),
        },
        participantRepository: {
          find: jest.fn().mockResolvedValue([]),
          createQueryBuilder: jest.fn().mockReturnValue(seatQb),
        },
        otpRepository: {
          findOne: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation((row: unknown) => row),
          save: jest.fn().mockImplementation((row: unknown) => row),
        },
        mailService: { sendTeamMemberOtp },
      });
      return { service, sendTeamMemberOtp };
    };

    it('refuses to send a code to an email with no CIEL account', async () => {
      const { service, sendTeamMemberOtp } = makeAccountService(null);
      await expect(
        service.sendTeamMemberOtp('Zubair@Example.com ', 'proj-1', true, true),
      ).rejects.toThrow(/has no CIEL student account yet/);
      expect(sendTeamMemberOtp).not.toHaveBeenCalled();
    });

    it('sends the code when the email is a registered account', async () => {
      const { service, sendTeamMemberOtp } = makeAccountService({
        id: 'acct-1',
      });
      await expect(
        service.sendTeamMemberOtp('zubair@example.com', 'proj-1', true, true),
      ).resolves.toEqual({ success: true, message: 'OTP sent successfully' });
      expect(sendTeamMemberOtp).toHaveBeenCalledTimes(1);
    });

    it('apply-stage sends (flag off) keep inviting emails without an account', async () => {
      const { service, sendTeamMemberOtp } = makeAccountService(null);
      await expect(
        service.sendTeamMemberOtp('new@example.com', 'proj-1', true),
      ).resolves.toEqual({ success: true, message: 'OTP sent successfully' });
      expect(sendTeamMemberOtp).toHaveBeenCalledTimes(1);
    });
  });

  it('still sends OTP for self-verify when the caller is already seated', async () => {
    const service = makeOtpService({ id: 'lead-1', isTeamLead: true });
    const result = await service.sendTeamMemberOtp('lead@test.edu', 'proj-1');
    expect(result).toEqual({
      success: true,
      message: 'OTP sent successfully',
    });
  });

  it('stores the OTP record against a normalized (trimmed, lowercased) email', async () => {
    const save = jest.fn().mockImplementation((row: unknown) => row);
    const service = makeService({
      participantRepository: { find: jest.fn().mockResolvedValue([]) },
      otpRepository: {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation((row: unknown) => row),
        save,
      },
      mailService: {
        sendTeamMemberOtp: jest.fn().mockResolvedValue(undefined),
      },
    });
    await service.sendTeamMemberOtp('  New@Test.EDU  ');
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'new@test.edu' }),
    );
  });

  it('skips a broken roster duplicate-check instead of 500ing the whole OTP send', async () => {
    const save = jest.fn().mockImplementation((row: unknown) => row);
    const service = makeService({
      participantRepository: {
        find: jest.fn().mockResolvedValue([]),
        createQueryBuilder: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          getOne: jest
            .fn()
            .mockRejectedValue(new Error('invalid input syntax for type uuid')),
        }),
      },
      otpRepository: {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation((row: unknown) => row),
        save,
      },
      mailService: {
        sendTeamMemberOtp: jest.fn().mockResolvedValue(undefined),
      },
    });
    const result = await service.sendTeamMemberOtp(
      'new@test.edu',
      'not-a-real-uuid',
      true,
    );
    expect(result).toEqual({ success: true, message: 'OTP sent successfully' });
    expect(save).toHaveBeenCalled();
  });

  it('turns an OTP-record save failure into a clean message instead of an unhandled 500', async () => {
    const service = makeService({
      participantRepository: { find: jest.fn().mockResolvedValue([]) },
      otpRepository: {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation((row: unknown) => row),
        save: jest
          .fn()
          .mockRejectedValue(new Error('relation "otps" has no column "foo"')),
      },
      mailService: {
        sendTeamMemberOtp: jest.fn().mockResolvedValue(undefined),
      },
    });
    await expect(service.sendTeamMemberOtp('new@test.edu')).rejects.toThrow(
      /Failed to send verification code/,
    );
  });
});

describe('StudentsService.confirmTeamMemberOtp', () => {
  it('looks up the OTP record by normalized email', async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    const service = makeService({ otpRepository: { findOne } });
    await expect(
      service.confirmTeamMemberOtp(' New@Test.EDU ', '123456'),
    ).rejects.toThrow(/Invalid OTP/);
    expect(findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { email: 'new@test.edu', otp: '123456' },
      }),
    );
  });

  it('turns an OTP lookup failure into a clean message instead of an unhandled 500', async () => {
    const service = makeService({
      otpRepository: {
        findOne: jest
          .fn()
          .mockRejectedValue(new Error('connection terminated')),
      },
    });
    await expect(
      service.confirmTeamMemberOtp('new@test.edu', '123456'),
    ).rejects.toThrow(/Could not verify the code right now/);
  });

  it('keeps the row as proof of verification (verifiedAt set, code burned) instead of deleting it', async () => {
    const record: {
      email: string;
      otp: string;
      expiresAt: Date;
      verifiedAt: Date | null;
    } = {
      email: 'new@test.edu',
      otp: '123456',
      expiresAt: new Date(Date.now() + 60000),
      verifiedAt: null,
    };
    const save = jest
      .fn()
      .mockImplementation((r: unknown) => Promise.resolve(r));
    const service = makeService({
      otpRepository: { findOne: jest.fn().mockResolvedValue(record), save },
    });
    const result = await service.confirmTeamMemberOtp('new@test.edu', '123456');
    expect(result).toEqual({ success: true, message: 'Email verified' });
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        otp: '',
        verifiedAt: expect.any(Date) as unknown,
      }),
    );
    expect(record.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('fails clearly when the verification cannot be recorded (apply would otherwise refuse the member)', async () => {
    const record = {
      email: 'new@test.edu',
      otp: '123456',
      expiresAt: new Date(Date.now() + 60000),
    };
    const service = makeService({
      otpRepository: {
        findOne: jest.fn().mockResolvedValue(record),
        save: jest.fn().mockRejectedValue(new Error('row locked')),
      },
    });
    await expect(
      service.confirmTeamMemberOtp('new@test.edu', '123456'),
    ).rejects.toThrow(/Could not record the verification/);
  });
});

describe('StudentsService.sendTeamMemberVerification', () => {
  it('turns a mail-send failure into a clean message instead of an unhandled 500', async () => {
    const service = makeService({
      mailService: {
        sendTeamMemberInvite: jest
          .fn()
          .mockRejectedValue(new Error('SMTP auth failed')),
      },
    });
    await expect(
      service.sendTeamMemberVerification('new@test.edu'),
    ).rejects.toThrow(/Failed to send the invitation email/);
  });
});

describe('StudentsService.updateStudentOpportunity — same guards as create', () => {
  const baseOpp = () => ({
    id: 'opp-1',
    creatorId: 'stu-1',
    isStudentCreated: true,
    admin_approved: false,
    status: 'pending_faculty',
    workflowStage: 'pending_faculty',
    executing_context: { student_pathway: 'university' },
    restricted_universities: ['BNU'],
    participation_scope: { rule: 'own_university_only' },
  });

  const setup = () => {
    const opp = baseOpp();
    const save = jest.fn((row: unknown) => Promise.resolve(row));
    const validateEditPatch = jest.fn();
    const service = makeService({
      opportunitiesRepository: {
        findOne: jest.fn().mockResolvedValue(opp),
        save,
      },
      usersRepository: {
        findOne: jest
          .fn()
          .mockResolvedValue({ id: 'stu-1', university: 'BNU' }),
      },
      opportunitiesService: {
        validateEditPatch,
        validateLocation: jest.fn(),
        validateTimeline: jest.fn(),
        snapshotStudentOpportunityResubmit: jest.fn(),
        isStudentOpportunityUnderReview: jest.fn().mockReturnValue(true),
        studentPendingEditNeedsResubmit: jest.fn().mockReturnValue(false),
        assertStudentTeamMode,
      },
    });
    return { service, opp, save, validateEditPatch, assertStudentTeamMode };
  };
  const assertStudentTeamMode = jest.fn((mode: unknown) =>
    Promise.resolve(mode ?? null),
  );

  it('validates team_mode against the stored mode and seats, and stores the result', async () => {
    const { service, opp, assertStudentTeamMode: check } = setup();
    check.mockClear();
    await service.updateStudentOpportunity(
      'stu-1',
      'opp-1',
      asEditDto({
        team_mode: 'private_team',
        timeline: { volunteers_required: 8 },
      }),
    );
    expect(check).toHaveBeenCalledWith(
      'private_team',
      { volunteers_required: 8 },
      { requireSeats: true, previous: undefined },
    );
    expect((opp as { team_mode?: unknown }).team_mode).toBe('private_team');
  });

  it('re-checks a private team when only the seats change', async () => {
    const { service, opp, assertStudentTeamMode: check } = setup();
    (opp as { team_mode?: unknown }).team_mode = 'private_team';
    check.mockClear();
    check.mockRejectedValueOnce(new Error('A private team has 1–20 seats'));
    await expect(
      service.updateStudentOpportunity(
        'stu-1',
        'opp-1',
        asEditDto({ timeline: { volunteers_required: 50 } }),
      ),
    ).rejects.toThrow(/1–20 seats/);
    expect(check).toHaveBeenCalledWith(
      'private_team',
      { volunteers_required: 50 },
      { requireSeats: true, previous: 'private_team' },
    );
  });

  it('does not touch team_mode on unrelated edits', async () => {
    const { service, assertStudentTeamMode: check } = setup();
    check.mockClear();
    await service.updateStudentOpportunity(
      'stu-1',
      'opp-1',
      asEditDto({ title: 'Renamed' }),
    );
    expect(check).not.toHaveBeenCalled();
  });

  it('refuses to widen the scope to all universities', async () => {
    const { service } = setup();
    await expect(
      service.updateStudentOpportunity(
        'stu-1',
        'opp-1',
        asEditDto({
          participation_scope: { rule: 'open_all_universities' },
        }),
      ),
    ).rejects.toThrow(/own university/);
  });

  it("forces restricted_universities to the student's own university, ignoring the client value", async () => {
    const { service, opp } = setup();
    await service.updateStudentOpportunity(
      'stu-1',
      'opp-1',
      asEditDto({
        title: 'New title',
        restricted_universities: ['LUMS', 'IBA'],
        participation_scope: {
          rule: 'own_university_only',
          university_names: ['LUMS'],
        },
      }),
    );
    const scope = opp.participation_scope as {
      university_names?: string[];
      creator_university_name?: string;
    };
    expect(opp.restricted_universities).toEqual(['BNU']);
    expect(scope.university_names).toEqual(['BNU']);
    expect(scope.creator_university_name).toBe('BNU');
  });

  it('runs the create-time validators on the edited keys', async () => {
    const { service, validateEditPatch } = setup();
    await service.updateStudentOpportunity(
      'stu-1',
      'opp-1',
      asEditDto({ supervision: { contact: 'teacher@uni.edu' } }),
    );
    expect(validateEditPatch).toHaveBeenCalledWith(
      expect.objectContaining({ supervision: { contact: 'teacher@uni.edu' } }),
    );
  });

  it('propagates a validator rejection (nothing is saved)', async () => {
    const { service, save, validateEditPatch } = setup();
    validateEditPatch.mockImplementation(() => {
      throw new Error('All safety_declaration checks must be true');
    });
    await expect(
      service.updateStudentOpportunity(
        'stu-1',
        'opp-1',
        asEditDto({ safety_declaration: {} }),
      ),
    ).rejects.toThrow(/safety_declaration/);
    expect(save).not.toHaveBeenCalled();
  });
});

describe('StudentsService.applyToOpportunity — dates, seats and team eligibility', () => {
  const addDays = (d: number) =>
    new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);

  const build = (opts: {
    timeline?: Record<string, unknown>;
    occupied?: number;
    scope?: Record<string, unknown>;
    memberUsers?: Array<Record<string, unknown>>;
    /** Teammate emails with a recent confirmed OTP row. Defaults to every address the tests use. */
    verifiedEmails?: string[];
  }) => {
    const opportunity: Record<string, unknown> = {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Project',
      status: 'active',
      admin_approved: true,
      workflowStage: 'live',
      timeline: opts.timeline ?? {
        start_date: addDays(-5),
        end_date: addDays(20),
        volunteers_required: 10,
      },
      participation_scope: opts.scope ?? { rule: 'open_all_universities' },
      supervision: { contact: 'faculty@uni.edu' },
    };
    const user = {
      id: 'lead',
      name: 'Lead',
      email: 'lead@uni.edu',
      university: 'BNU',
      department: 'Arch',
    };
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
      getMany: jest.fn().mockResolvedValue(opts.memberUsers ?? []),
    };
    const createApplication = jest
      .fn()
      .mockResolvedValue({ id: 'app-1', internalStatus: 'pending_faculty' });
    const chain: unknown = new Proxy(
      {},
      {
        get: (_t, prop: string) => {
          if (prop === 'getMany' || prop === 'getRawMany')
            return jest.fn().mockResolvedValue([]);
          if (prop === 'getOne' || prop === 'getRawOne')
            return jest.fn().mockResolvedValue(null);
          if (prop === 'getCount') return jest.fn().mockResolvedValue(0);
          return jest.fn().mockReturnValue(chain);
        },
      },
    );
    const apps = {
      hasOpenPipelineApplication: jest.fn().mockResolvedValue(false),
      findLatestForStudentOpportunity: jest.fn().mockResolvedValue(null),
      isTerminalRejection: jest.fn().mockReturnValue(false),
      collectClaimedEmailsOnOpenApplications: jest
        .fn()
        .mockResolvedValue(new Set()),
      isTeamSlugInUseOnOpportunity: jest.fn().mockResolvedValue(false),
      countSeatsInFlight: jest.fn().mockResolvedValue(0),
      createApplication,
      toPublicApplicationStatus: jest.fn().mockReturnValue('pending'),
      applicationStage: jest.fn().mockReturnValue('faculty'),
    };
    const service = makeService({
      opportunitiesRepository: {
        findOne: jest.fn().mockResolvedValue(opportunity),
      },
      usersRepository: {
        findOne: jest.fn().mockResolvedValue(user),
        createQueryBuilder: jest.fn(() => qb),
      },
      participantRepository: {
        findOne: jest.fn().mockResolvedValue(null),
        find: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(opts.occupied ?? 0),
        createQueryBuilder: jest.fn(() => chain),
      },
      opportunityApplicationsService: apps,
      otpRepository: {
        find: jest.fn().mockResolvedValue(
          (
            opts.verifiedEmails ?? ['a@uni.edu', 'b@uni.edu', 'a@other.edu']
          ).map((email) => ({
            email,
            otp: '',
            expiresAt: new Date(),
            verifiedAt: new Date(),
            projectId: '11111111-1111-4111-8111-111111111111',
          })),
        ),
      },
      mailService: {
        sendFacultyApprovalRequest: jest.fn(),
        sendFacultyCollaboratorNotice: jest.fn(),
        sendApplicationSubmitted: jest.fn(),
      },
    });
    return { service, opportunity, createApplication };
  };

  const dto = (over: Record<string, unknown> = {}) =>
    ({
      opportunityId: '11111111-1111-4111-8111-111111111111',
      participation_type: 'individual',
      primary_faculty_email: 'faculty@uni.edu',
      contact_phone_e164: '+923001234567',
      ...over,
    }) as unknown as ApplyOpportunityDto;

  it('accepts an eligible individual application while the project is running', async () => {
    const { service, createApplication } = build({});
    await expect(
      service.applyToOpportunity('lead', dto()),
    ).resolves.toMatchObject({ success: true });
    expect(createApplication).toHaveBeenCalled();
  });

  it('re-checks seats atomically when inserting (seat guard: listing seats + people on this application)', async () => {
    const { service, createApplication } = build({});
    await service.applyToOpportunity(
      'lead',
      dto({
        participation_type: 'team',
        team_members: [
          { email: 'a@uni.edu', name: 'A', mobile: '03001111111' },
          { email: 'b@uni.edu', name: 'B', mobile: '03002222222' },
        ],
      }),
    );
    expect(createApplication).toHaveBeenCalledWith(
      expect.objectContaining({ studentUserId: 'lead' }),
      { seats: 10, requested: 3 },
    );
  });

  it('refuses every application on a private team (the creator adds members in the report)', async () => {
    const { service, opportunity, createApplication } = build({});
    opportunity.team_mode = 'private_team';
    await expect(service.applyToOpportunity('lead', dto())).rejects.toThrow(
      /private team/i,
    );
    expect(createApplication).not.toHaveBeenCalled();
  });

  it('still accepts applications on an open builder listing', async () => {
    const { service, opportunity, createApplication } = build({});
    opportunity.team_mode = 'open';
    await expect(
      service.applyToOpportunity('lead', dto()),
    ).resolves.toMatchObject({ success: true });
    expect(createApplication).toHaveBeenCalled();
  });

  it('refuses NEW applications after the project end date, even inside the 60-day reporting window', async () => {
    const { service, createApplication } = build({
      timeline: {
        start_date: addDays(-40),
        end_date: addDays(-10),
        volunteers_required: 10,
      },
    });
    await expect(service.applyToOpportunity('lead', dto())).rejects.toThrow(
      /has ended, so new applications are closed/,
    );
    expect(createApplication).not.toHaveBeenCalled();
  });

  it('refuses when every seat is taken', async () => {
    const { service, createApplication } = build({ occupied: 10 });
    await expect(service.applyToOpportunity('lead', dto())).rejects.toThrow(
      /All seats .* are taken/,
    );
    expect(createApplication).not.toHaveBeenCalled();
  });

  it('refuses a team that needs more seats than are still free', async () => {
    const { service } = build({ occupied: 8 }); // 2 free; lead + 2 members needs 3
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({
          participation_type: 'team',
          team_members: [
            { email: 'a@uni.edu', name: 'A', mobile: '03001111111' },
            { email: 'b@uni.edu', name: 'B', mobile: '03002222222' },
          ],
        }),
      ),
    ).rejects.toThrow(/Only 2 seats left/);
  });

  it('refuses a team member whose account is not eligible (different university than the opportunity allows)', async () => {
    const { service, createApplication } = build({
      scope: {
        rule: 'own_university_only',
        creator_university_name: 'BNU',
        university_names: ['BNU'],
      },
      memberUsers: [
        {
          id: 'm1',
          email: 'a@other.edu',
          university: 'LUMS',
          department: 'CS',
        },
      ],
    });
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({
          participation_type: 'team',
          team_members: [
            {
              email: 'a@other.edu',
              name: 'A',
              mobile: '03001111111',
              university: 'BNU',
            },
          ],
        }),
      ),
    ).rejects.toThrow(
      /a@other.edu is at LUMS, but this opportunity is open to/,
    );
    expect(createApplication).not.toHaveBeenCalled();
  });

  it('refuses a teammate declared at a university outside the listing scope, account or not', async () => {
    const { service, createApplication } = build({
      scope: {
        rule: 'own_university_only',
        creator_university_name: 'Beaconhouse National University (BNU)',
      },
    });
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({
          participation_type: 'team',
          team_members: [
            {
              email: 'a@uni.edu',
              name: 'Ayesha',
              mobile: '03001111111',
              university: 'LUMS',
            },
          ],
        }),
      ),
    ).rejects.toThrow(
      /Ayesha is at LUMS, but this opportunity is open to Beaconhouse National University \(BNU\) students only/,
    );
    expect(createApplication).not.toHaveBeenCalled();
  });

  it('accepts the short profile spelling of the host university ("BNU") for lead and teammates', async () => {
    const { service, createApplication } = build({
      scope: {
        rule: 'own_university_only',
        creator_university_name: 'Beaconhouse National University (BNU)',
      },
      memberUsers: [
        { id: 'm1', email: 'a@uni.edu', university: 'BNU', department: 'CS' },
      ],
    });
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({
          participation_type: 'team',
          team_members: [
            {
              email: 'a@uni.edu',
              name: 'A',
              mobile: '03001111111',
              university: 'BNU',
            },
          ],
        }),
      ),
    ).resolves.toMatchObject({ success: true });
    expect(createApplication).toHaveBeenCalled();
  });

  it('refuses a teammate with no CIEL account on a university-restricted listing (declared university is not trusted)', async () => {
    const { service, createApplication } = build({
      scope: {
        rule: 'own_university_only',
        creator_university_name: 'Beaconhouse National University (BNU)',
      },
    });
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({
          participation_type: 'team',
          team_members: [
            {
              email: 'a@uni.edu',
              name: 'A',
              mobile: '03001111111',
              university: 'BNU',
            },
          ],
        }),
      ),
    ).rejects.toThrow(/a@uni.edu has no CIEL student account/);
    expect(createApplication).not.toHaveBeenCalled();
  });

  it('refuses a "team" with nobody besides the lead', async () => {
    const { service, createApplication } = build({});
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({ participation_type: 'team', team_members: [] }),
      ),
    ).rejects.toThrow(/at least one teammate/);
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({
          participation_type: 'team',
          team_members: [
            { email: 'lead@uni.edu', name: 'Lead', mobile: '03001111111' },
          ],
        }),
      ),
    ).rejects.toThrow(/at least one teammate/);
    expect(createApplication).not.toHaveBeenCalled();
  });

  it('refuses two roster rows (lead row included) sharing one CNIC', async () => {
    const { service } = build({});
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({
          participation_type: 'team',
          team_members: [
            {
              email: 'lead@uni.edu',
              name: 'Lead',
              mobile: '03001111111',
              cnic: '35202-1234567-1',
              role: 'Lead',
            },
            {
              email: 'a@uni.edu',
              name: 'A',
              mobile: '03002222222',
              cnic: '3520212345671',
            },
          ],
        }),
      ),
    ).rejects.toThrow(/A and Lead have the same CNIC/);
  });

  it('refuses a teammate whose email has no confirmed OTP', async () => {
    const { service, createApplication } = build({
      verifiedEmails: ['b@uni.edu'],
    });
    await expect(
      service.applyToOpportunity(
        'lead',
        dto({
          participation_type: 'team',
          team_members: [
            { email: 'a@uni.edu', name: 'A', mobile: '03001111111' },
            { email: 'b@uni.edu', name: 'B', mobile: '03002222222' },
          ],
        }),
      ),
    ).rejects.toThrow(/a@uni.edu has not confirmed the email OTP yet/);
    expect(createApplication).not.toHaveBeenCalled();
  });
});

describe('StudentsService.updateStudentOpportunity — lifecycle guards and resubmit', () => {
  const setupWith = (
    oppOverrides: Record<string, unknown>,
    serviceOverrides: Record<string, unknown> = {},
  ) => {
    const opp: Record<string, unknown> = {
      id: 'opp-1',
      creatorId: 'stu-1',
      isStudentCreated: true,
      admin_approved: false,
      status: 'pending_faculty',
      workflowStage: 'pending_faculty',
      executing_context: { student_pathway: 'university' },
      restricted_universities: ['BNU'],
      participation_scope: { rule: 'own_university_only' },
      version: 1,
      rejectionReason: null,
      ...oppOverrides,
    };
    const save = jest.fn((row: unknown) => Promise.resolve(row));
    const notifyFaculty = jest.fn().mockResolvedValue(undefined);
    const notifyPartner = jest.fn().mockResolvedValue(undefined);
    const pendingNeedsResubmit = jest.fn().mockReturnValue(false);
    const applyResubmit = jest.fn((row: Record<string, unknown>) => {
      row.workflowStage = 'pending_admin';
      row.status = 'pending_approval';
      row.adminApprovalStatus = 'pending';
      return Promise.resolve({ notifyFaculty: false, notifyPartner: false });
    });
    const service = makeService({
      opportunitiesRepository: {
        findOne: jest.fn().mockResolvedValue(opp),
        save,
      },
      usersRepository: {
        findOne: jest
          .fn()
          .mockResolvedValue({ id: 'stu-1', university: 'BNU' }),
      },
      opportunitiesService: {
        validateEditPatch: jest.fn(),
        validateLocation: jest.fn(),
        validateTimeline: jest.fn(),
        snapshotStudentOpportunityResubmit: jest.fn().mockReturnValue({
          facultyEmail: 'teacher@uni.edu',
          partnerEmail: null,
          requiresPartner: false,
          material: '{}',
        }),
        isStudentOpportunityUnderReview: jest.fn().mockReturnValue(true),
        studentPendingEditNeedsResubmit: pendingNeedsResubmit,
        applyStudentCreatedOpportunityResubmit: applyResubmit,
        notifyFacultyForStudentOpportunityVerification: notifyFaculty,
        notifyPartnerForStudentOpportunityPartnerQueue: notifyPartner,
      },
      ...serviceOverrides,
    });
    return {
      service,
      opp,
      save,
      applyResubmit,
      notifyFaculty,
      notifyPartner,
      pendingNeedsResubmit,
    };
  };

  it('refuses to edit a LIVE listing (nothing saved)', async () => {
    const { service, save } = setupWith({
      admin_approved: true,
      status: 'active',
      workflowStage: 'live',
    });
    await expect(
      service.updateStudentOpportunity(
        'stu-1',
        'opp-1',
        asEditDto({ title: 'Rewrite after going live' }),
      ),
    ).rejects.toThrow(/Approved opportunities cannot be updated/);
    expect(save).not.toHaveBeenCalled();
  });

  it('refuses to edit a permanently rejected listing (nothing saved)', async () => {
    const { service, save } = setupWith({
      status: 'rejected',
      workflowStage: 'rejected',
      facultyApprovalStatus: 'rejected',
    });
    await expect(
      service.updateStudentOpportunity(
        'stu-1',
        'opp-1',
        asEditDto({ title: 'Try again' }),
      ),
    ).rejects.toThrow(/permanently rejected/);
    expect(save).not.toHaveBeenCalled();
  });

  it('refuses a student who is not the creator', async () => {
    const { service, save } = setupWith({ creatorId: 'someone-else' });
    await expect(
      service.updateStudentOpportunity(
        'stu-1',
        'opp-1',
        asEditDto({ title: 'Not mine' }),
      ),
    ).rejects.toThrow(/do not have access/);
    expect(save).not.toHaveBeenCalled();
  });

  it('a routine edit while pending keeps the stage, bumps nothing, and reports a plain update', async () => {
    const { service, opp, applyResubmit } = setupWith({});
    const res = await service.updateStudentOpportunity(
      'stu-1',
      'opp-1',
      asEditDto({ title: 'Typo fix' }),
    );
    expect(res.message).toBe('Opportunity updated successfully');
    expect(opp.workflowStage).toBe('pending_faculty');
    expect(opp.version).toBe(1);
    expect(applyResubmit).not.toHaveBeenCalled();
  });

  it('an edit while pending that changes what was approved is resubmitted (material re-approval on)', async () => {
    const { service, opp, applyResubmit, notifyFaculty, pendingNeedsResubmit } =
      setupWith({ status: 'pending_approval', workflowStage: 'pending_admin' });
    pendingNeedsResubmit.mockReturnValueOnce(true);
    applyResubmit.mockImplementationOnce((row: Record<string, unknown>) => {
      row.workflowStage = 'pending_faculty';
      row.status = 'pending_faculty';
      return Promise.resolve({ notifyFaculty: true, notifyPartner: false });
    });
    const res = await service.updateStudentOpportunity(
      'stu-1',
      'opp-1',
      asEditDto({ title: 'New dates' }),
    );
    expect(res.message).toBe('Opportunity updated and resubmitted for review');
    expect(applyResubmit).toHaveBeenCalledWith(
      opp,
      expect.objectContaining({ material: '{}' }),
      { reopenOnMaterialChange: true },
    );
    expect(opp.version).toBe(2);
    expect(opp.workflowStage).toBe('pending_faculty');
    expect(notifyFaculty).toHaveBeenCalledTimes(1);
  });

  it('an edit during revision resubmits: pipeline re-planned, reason cleared, version bumped, reviewers notified per plan', async () => {
    const { service, opp, applyResubmit, notifyFaculty, notifyPartner } =
      setupWith({
        status: 'revision',
        workflowStage: 'revision',
        adminApprovalStatus: 'revision_requested',
        rejectionReason: 'Add the schedule.',
      });
    applyResubmit.mockImplementationOnce((row: Record<string, unknown>) => {
      row.workflowStage = 'pending_faculty';
      row.status = 'pending_faculty';
      return Promise.resolve({ notifyFaculty: true, notifyPartner: false });
    });

    const res = await service.updateStudentOpportunity(
      'stu-1',
      'opp-1',
      asEditDto({ title: 'Schedule added' }),
    );

    expect(res.message).toBe('Opportunity updated and resubmitted for review');
    expect(applyResubmit).toHaveBeenCalledTimes(1);
    expect(opp.rejectionReason).toBeNull();
    expect(opp.version).toBe(2);
    expect(opp.workflowStage).toBe('pending_faculty');
    expect(notifyFaculty).toHaveBeenCalledTimes(1);
    expect(notifyPartner).not.toHaveBeenCalled();
  });
});
