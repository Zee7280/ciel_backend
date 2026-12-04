import {
  hostOrganisationKey,
  studentOpportunityMaterialSignature as sig,
} from './student-opportunity-material.util';

/** A student listing as the wizard saves it (fictional data). */
const base = () => ({
  title: 'Reading corner',
  mode: 'In-person',
  types: ['community_service', 'education'],
  location: { city: 'Lahore', venue: 'Model Town Library', pin: '31.48,74.32' },
  timeline: {
    type: 'fixed',
    start_date: '2027-01-10',
    end_date: '2027-02-10',
    expected_hours: 20,
    volunteers_required: 5,
  },
  participation_scope: {
    rule: 'own_university_departments',
    department_restriction: { scope: 'specific', departments: ['CS', 'EE'] },
  },
  executing_context: {
    type: 'partner',
    partner: { organization_name: 'Sunrise Trust', official_email: 'a@x.test' },
  },
  partner_organization: {
    organization_name: 'Sunrise Trust',
    contact_person: 'Ayesha',
    official_email: 'a@x.test',
  },
  supervision: { contact: 'fac@uni.test', supervisor_name: 'Dr Faculty' },
  objectives: { description: 'Weekly reading sessions' },
  student_contact: '+923001234567',
});

describe('studentOpportunityMaterialSignature', () => {
  it('the wizard re-saving the same listing (text spacing, case, number as text, list order) is no change', () => {
    const a = base();
    const b = {
      ...base(),
      types: ['education', 'community_service'],
      location: {
        city: ' lahore ',
        venue: 'Model  Town Library',
        pin: '31.48,74.32',
        mapSearch: 'x',
      },
      timeline: {
        ...base().timeline,
        expected_hours: '20',
        start_date: '2027-01-10T00:00:00.000Z',
      },
      participation_scope: {
        rule: 'own_university_departments',
        department_restriction: {
          scope: 'specific',
          departments: ['EE', 'CS'],
        },
      },
    };
    expect(sig(b)).toBe(sig(a));
  });

  it('a contact typo, a new title or description keeps the signature (faculty approval stays)', () => {
    const a = base();
    const b = {
      ...base(),
      title: 'Reading corner (fixed)',
      objectives: { description: 'Weekly reading sessions for children' },
      student_contact: '+923009999999',
      supervision: { contact: 'fac@uni.test', supervisor_name: 'Dr. Faculty' },
      partner_organization: {
        organization_name: 'Sunrise Trust',
        contact_person: 'Ayesha Khan',
        official_email: 'ayesha@x.test',
      },
    };
    expect(sig(b)).toBe(sig(a));
  });

  it.each([
    [
      'host organisation',
      {
        partner_organization: { organization_name: 'Other Trust' },
        executing_context: {
          type: 'partner',
          partner: { organization_name: 'Other Trust' },
        },
      },
    ],
    [
      'independent instead of a partner',
      {
        executing_context: { type: 'independent' },
        partner_organization: null,
      },
    ],
    ['site city', { location: { ...base().location, city: 'Karachi' } }],
    ['site venue', { location: { ...base().location, venue: 'Park' } }],
    ['mode', { mode: 'Remote', location: null }],
    ['activity type', { types: ['community_service'] }],
    ['seats', { timeline: { ...base().timeline, volunteers_required: 8 } }],
    [
      'who may join',
      {
        participation_scope: {
          rule: 'own_university_only',
          department_restriction: { scope: 'all', departments: [] },
        },
      },
    ],
    [
      'start date',
      { timeline: { ...base().timeline, start_date: '2027-01-12' } },
    ],
    ['end date', { timeline: { ...base().timeline, end_date: '2027-03-01' } }],
    ['hours', { timeline: { ...base().timeline, expected_hours: 30 } }],
  ])('%s changes the signature', (_label, over) => {
    expect(sig({ ...base(), ...over })).not.toBe(sig(base()));
  });

  it('reads the host name from any place an older wizard stored it', () => {
    expect(
      hostOrganisationKey({
        supervision: { partner_org_name: ' Sunrise  Trust ' },
      }),
    ).toBe('sunrise trust');
    expect(
      hostOrganisationKey({
        external_partner_collaboration: { organization_name: 'Sunrise Trust' },
      }),
    ).toBe('sunrise trust');
    expect(hostOrganisationKey({})).toBe('');
  });

  it('never throws on missing or odd values', () => {
    expect(() =>
      sig({
        location: 'x',
        timeline: null,
        participation_scope: [],
        types: 'community_service',
      }),
    ).not.toThrow();
  });
});
