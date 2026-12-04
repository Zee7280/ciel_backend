/**
 * Public homepage ledger (real Nest app + scratch Postgres, fictional people): one team on one
 * opportunity is credited once even when a teammate files their own copy of the team report, and
 * only seated members count as "people serving" (pending applicants never do).
 */
import { bootHarness, Harness, oppPayload } from './e2e/harness';
import { UserRole } from '../src/users/enums/user-role.enum';
import { Participation } from '../src/engagement/entities/participant.entity';
import { StudentReport } from '../src/reports/entities/student-report.entity';

type Stats = {
  people_serving: number;
  people_reached: number;
  report_verified_hours: number;
  resources_deployed_pkr: number;
  community_dividend_pkr: number;
  out_of_pocket_pkr: number;
  dividend_hourly_rate_pkr: number;
};

describe('Public ledger credits each team once (real app)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness();
  });
  afterAll(async () => {
    await h.app.close();
  });

  const stats = async (): Promise<Stats> => {
    const res = await h.as(null).get('/public/platform-stats');
    expect(res.status).toBe(200);
    expect(String(res.headers['cache-control'])).toContain('s-maxage=60');
    return (res.body as { data: Stats }).data;
  };

  it('team copies, pending applicants and a second team on the same opportunity', async () => {
    const before = await stats();

    const org = await h.makeOrg();
    const ngo = await h.makeUser(UserRole.NGO, { org });
    const opp = await h.as(ngo).post('/opportunities').send(oppPayload());
    expect(opp.status).toBe(201);
    const projectId = (opp.body as { id: string }).id;

    const seats = h.ds.getRepository(Participation);
    const seat = async (teamId: string | null, status: string) => {
      const u = await h.makeUser(UserRole.STUDENT, {
        overrides: { city: 'Lahore' },
      });
      await seats.save(
        seats.create({
          projectId,
          studentId: u.id,
          teamId: teamId ?? undefined,
          fullName: u.email,
          status,
          email: u.email,
          mobile: '+923005550000',
          cnic: 'enc',
          cnicHash: `hash-${u.email}`,
          cnicLast4: '0000',
          universityId: 'e2e',
          universityName: 'E2E University',
          academicProgram: 'BS CS',
          yearOfStudy: '3rd Year',
          department: 'Computer Science',
          academicIntegrationType: 'Voluntary',
          emailVerified: true,
          mobileVerified: true,
          attendanceApproverType: 'partner',
        } as Partial<Participation>),
      );
      return u;
    };
    const lead = await seat('team-one', 'approved');
    const member = await seat('team-one', 'accepted');
    await seat('team-one', 'pending'); // invited, never seated
    await seat(null, 'pending_payment_approval'); // applicant only
    const otherLead = await seat('team-two', 'approved');

    const reports = h.ds.getRepository(StudentReport);
    const verified = (
      studentId: string,
      hours: number,
      people: number,
      pkr: number,
    ) =>
      reports.save(
        reports.create({
          studentId,
          opportunityId: projectId,
          project_id: projectId,
          status: 'verified',
          admin_status: 'approved',
          adminApprovedAt: new Date('2026-11-20T06:00:00Z'),
          section1: { metrics: { total_verified_hours: hours } },
          section4: { total_beneficiaries: String(people) },
          section6: {
            use_resources: 'yes',
            resources: pkr
              ? [
                  {
                    type: 'Financial',
                    amount: String(pkr),
                    unit: 'PKR',
                    source: 'Partner',
                  },
                ]
              : [],
          },
        } as unknown as Partial<StudentReport>),
      );
    await verified(lead.id, 80, 50, 10000);
    await verified(member.id, 80, 50, 10000); // the teammate's copy of the same team report
    await verified(otherLead.id, 20, 10, 0);

    const after = await stats();
    expect(after.report_verified_hours - before.report_verified_hours).toBe(
      100,
    );
    expect(after.people_reached - before.people_reached).toBe(60);
    expect(after.resources_deployed_pkr - before.resources_deployed_pkr).toBe(
      10000,
    );
    expect(after.people_serving - before.people_serving).toBe(3);
    expect(after.dividend_hourly_rate_pkr).toBe(192.31);
    expect(after.community_dividend_pkr).toBe(
      Math.round(
        after.report_verified_hours * 192.31 + after.out_of_pocket_pkr,
      ),
    );
  });

  it('a CIEL PK test listing ("DO NOT APPLY") adds nothing to the public numbers', async () => {
    const before = await stats();
    const org = await h.makeOrg();
    const ngo = await h.makeUser(UserRole.NGO, { org });
    const opp = await h
      .as(ngo)
      .post('/opportunities')
      .send(
        oppPayload({ title: 'CIEL PK TEST 9: DO NOT APPLY: Reading corner' }),
      );
    expect(opp.status).toBe(201);
    const projectId = (opp.body as { id: string }).id;
    const tester = await h.makeUser(UserRole.STUDENT, {
      overrides: { city: 'Lahore' },
    });
    const reports = h.ds.getRepository(StudentReport);
    await reports.save(
      reports.create({
        studentId: tester.id,
        opportunityId: projectId,
        project_id: projectId,
        status: 'verified',
        admin_status: 'approved',
        adminApprovedAt: new Date(),
        section1: { metrics: { total_verified_hours: 21 } },
        section4: { total_beneficiaries: '60' },
        section11: { ai_generated_impact_score: 99 },
      } as unknown as Partial<StudentReport>),
    );
    const after = (await h.as(null).get('/public/platform-stats')).body as {
      data: Stats & { verified_records: number; avg_cii_score: number };
    };
    const b = before as Stats & {
      verified_records: number;
      avg_cii_score: number;
    };
    expect(after.data.report_verified_hours).toBe(b.report_verified_hours);
    expect(after.data.people_reached).toBe(b.people_reached);
    expect(after.data.verified_records).toBe(b.verified_records);
    expect(after.data.avg_cii_score).toBe(b.avg_cii_score);
  });
});
