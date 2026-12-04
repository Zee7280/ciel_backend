import {
  PlatformStatsService,
  averagePublishedCii,
} from './platform-stats.service';
import {
  dedupePartnerNames,
  isServedParticipationStatus,
  reportingUnitKey,
} from './platform-stats.ledger.util';

type Ledger = {
  peopleServing: number;
  peopleReached: number;
  verifiedHours: number;
  resourcesDeployedPkr: number;
  outOfPocketPkr: number;
  communityDividendPkr: number;
  cities: Array<{
    id: string;
    peopleServing: number;
    peopleServed: number;
    verifiedHours: number;
    verifiedReports: number;
  }>;
  sdgs: Array<{
    number: number;
    peopleServed: number;
    attributedHours: number;
  }>;
  recentActivity: Array<{ hours: number }>;
  topCommunityRecord: {
    title: string;
    cii: number;
    badge: string | null;
    city: string | null;
  } | null;
};

const noop = <T>(): T => ({}) as T;

function report(
  id: string,
  studentId: string,
  opportunityId: string | null,
  totals: { hours: number; people: number; pkr?: number },
) {
  return {
    id,
    studentId,
    opportunityId,
    project_id: null,
    student: { city: 'Lahore' },
    opportunity: opportunityId
      ? {
          id: opportunityId,
          title: 'Reading circle',
          sdg: '4',
          organization: null,
        }
      : null,
    primary_sdg_goal: 4,
    section1: { metrics: { total_verified_hours: totals.hours } },
    section3: null,
    section4: { total_beneficiaries: String(totals.people) },
    section6: totals.pkr
      ? {
          resources: [
            {
              type: 'Financial',
              unit: 'PKR',
              amount: totals.pkr,
              source: 'Partner',
            },
          ],
        }
      : null,
    section7: null,
    adminApprovedAt: new Date('2026-11-20T10:00:00Z'),
  };
}

function ledgerFor(
  reports: unknown[],
  participations: Array<Record<string, unknown>>,
): Promise<Ledger> {
  const qb = {
    innerJoin: () => qb,
    select: () => qb,
    addSelect: () => qb,
    where: () => qb,
    andWhere: () => qb,
    groupBy: () => qb,
    addGroupBy: () => qb,
    getRawMany: () => Promise.resolve([]),
  };
  const service = new PlatformStatsService(
    noop(),
    noop(),
    noop(),
    { find: jest.fn().mockResolvedValue(participations) } as never,
    { createQueryBuilder: () => qb } as never,
    { find: jest.fn().mockResolvedValue(reports) } as never,
    noop(),
    noop(),
    noop(),
    noop(),
  );
  return (
    service as unknown as {
      computeCommunityLedger: (q: unknown[]) => Promise<Ledger>;
    }
  ).computeCommunityLedger([]);
}

describe('public ledger: one team on one project is credited once', () => {
  const OPP = 'opp-reading';
  const seat = (studentId: string, teamId: string | null, status: string) => ({
    id: `p-${studentId}`,
    projectId: OPP,
    studentId,
    email: `${studentId}@uni.example`,
    status,
    teamId,
  });

  it("a teammate's own copy of the team report does not double hours, people served or PKR", async () => {
    const ledger = await ledgerFor(
      [
        report('r-lead', 's1', OPP, { hours: 80, people: 50, pkr: 10000 }),
        report('r-member', 's2', OPP, { hours: 80, people: 50, pkr: 10000 }),
      ],
      [seat('s1', 'T1', 'approved'), seat('s2', 'T1', 'accepted')],
    );
    expect(ledger.verifiedHours).toBe(80);
    expect(ledger.peopleReached).toBe(50);
    expect(ledger.resourcesDeployedPkr).toBe(10000);
    expect(ledger.peopleServing).toBe(2);
    expect(ledger.communityDividendPkr).toBe(Math.round(80 * 192.31));
    // Cities and SDGs add up to the same unit totals.
    const lahore = ledger.cities.find((c) => c.id === 'lahore')!;
    expect(lahore).toMatchObject({
      peopleServing: 2,
      peopleServed: 50,
      verifiedHours: 80,
      verifiedReports: 2,
    });
    expect(ledger.sdgs.find((s) => s.number === 4)).toMatchObject({
      peopleServed: 50,
      attributedHours: 80,
    });
  });

  it('pending applicants and rejected rows are not people serving; a second team on the same opportunity is its own unit', async () => {
    const ledger = await ledgerFor(
      [
        report('r-t1', 's1', OPP, { hours: 80, people: 50 }),
        report('r-t2', 's5', OPP, { hours: 20, people: 10 }),
      ],
      [
        seat('s1', 'T1', 'approved'),
        seat('s2', 'T1', 'finalized'),
        seat('s3', 'T1', 'pending'),
        seat('s4', null, 'pending_payment_approval'),
        seat('s6', 'T1', 'rejected'),
        seat('s5', 'T2', 'approved'),
      ],
    );
    expect(ledger.peopleServing).toBe(3); // T1: s1, s2 · T2: s5
    expect(ledger.verifiedHours).toBe(100);
    expect(ledger.peopleReached).toBe(60);
  });

  it('students reporting on the same opportunity without a team each count once, with their own totals', async () => {
    const ledger = await ledgerFor(
      [
        report('r-a', 'sa', OPP, { hours: 16, people: 30 }),
        report('r-b', 'sb', OPP, { hours: 18, people: 20 }),
        report('r-none', 'sc', null, { hours: 6, people: 5 }),
      ],
      [seat('sa', null, 'approved'), seat('sb', null, 'approved')],
    );
    expect(ledger.peopleServing).toBe(3);
    expect(ledger.verifiedHours).toBe(40);
    expect(ledger.peopleReached).toBe(55);
  });

  it('helpers: served statuses and unit keys', () => {
    for (const s of ['approved', 'Verified', 'paid', 'accepted', 'finalized'])
      expect(isServedParticipationStatus(s)).toBe(true);
    for (const s of [
      'pending',
      'pending_payment_approval',
      'pending_faculty_approval',
      'rejected',
      '',
      null,
    ])
      expect(isServedParticipationStatus(s)).toBe(false);
    expect(
      reportingUnitKey({ projectId: 'p', teamId: 't', studentId: 's' }),
    ).toBe('p:team:t');
    expect(reportingUnitKey({ projectId: 'p', studentId: 's' })).toBe(
      'p:student:s',
    );
    expect(reportingUnitKey({ studentId: 's', reportId: 'r' })).toBe(
      'report:r',
    );
  });
});

describe('public ledger: CIEL PK test listings, published CII and partner names', () => {
  const locked = (cii: number, badge: string) => ({
    ciiV45: { finalCII: cii, finalBadge: { name: badge, level: 4 } },
    ciiV45Lock: { locked: true, adminApprovedScore: cii },
  });

  it('a "DO NOT APPLY" test listing adds nothing to the public ledger', async () => {
    const real = report('r-real', 's1', 'opp-real', { hours: 16, people: 40 });
    const test = {
      ...report('r-test', 's2', 'opp-test', { hours: 21, people: 60 }),
      opportunity: {
        id: 'opp-test',
        title: 'CIEL PK TEST 2: DO NOT APPLY: SOS Class Transformation',
        sdg: '10',
        organization: null,
      },
    };
    const ledger = await ledgerFor([real, test], []);
    expect(ledger.verifiedHours).toBe(16);
    expect(ledger.peopleReached).toBe(40);
    expect(ledger.recentActivity).toHaveLength(1);
  });

  it('spotlights the highest CIEL PK-approved CII; an unapproved draft never wins', async () => {
    const a = {
      ...report('r-a', 'sa', 'opp-a', { hours: 16, people: 40 }),
      ...locked(78, 'Developing Impact Contributor'),
    };
    const b = {
      ...report('r-b', 'sb', 'opp-b', { hours: 16, people: 40 }),
      ...locked(84, 'Distinguished Impact Contributor'),
    };
    const draft = {
      ...report('r-c', 'sc', 'opp-c', { hours: 16, people: 40 }),
      ciiV45: { finalCII: 95, diagnosticCII: 95 },
      ciiV45Lock: null,
    };
    const ledger = await ledgerFor([a, b, draft], []);
    expect(ledger.topCommunityRecord).toMatchObject({
      title: 'Reading circle',
      cii: 84,
      badge: 'Distinguished Impact Contributor',
      city: 'Lahore',
    });
  });

  it('average CII is the published one: the locked CII, else the pre-analyser Section 11 score', () => {
    expect(
      averagePublishedCii([
        {
          section11: { ai_generated_impact_score: 60 },
          ciiV45: { finalCII: 80 },
          ciiV45Lock: { locked: true },
        },
        {
          section11: { ai_generated_impact_score: 70 },
          ciiV45: null,
          ciiV45Lock: null,
        },
        { section11: null, ciiV45: null, ciiV45Lock: null },
      ] as never),
    ).toBe(75);
    expect(averagePublishedCii([])).toBe(0);
  });

  it('one partner however it was typed; never an email on the map', () => {
    expect(
      dedupePartnerNames([
        'ALKHIDMAT FOUNDATION',
        'Al Khidmat Foundation',
        'HIGH LIFE',
        'HIGHLIFE',
        'Info@thegrassrootsfoundation.co',
      ]),
    ).toEqual([
      'Al Khidmat Foundation',
      'HIGH LIFE',
      'thegrassrootsfoundation.co',
    ]);
  });
});
