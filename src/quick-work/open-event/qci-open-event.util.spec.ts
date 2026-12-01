import {
  attendanceWindows,
  newJoinCode,
  openEventErrors,
  pktInstant,
  pktToday,
  registrationBlock,
  type QciOpenEventFields,
} from './qci-open-event.util';

const base = (o: Partial<QciOpenEventFields> = {}): QciOpenEventFields => ({
  title: 'Campus Tree Plantation Drive',
  activityType: 'Tree plantation drive',
  activityTypeOther: '',
  eventDate: '2026-12-05',
  startTime: '09:00',
  endTime: '12:00',
  online: false,
  location: 'University main lawn, Lahore',
  locationPin: '31.470500,74.409000',
  radiusMeters: 150,
  host: '',
  hostEmail: '',
  sdgs: [15, 13],
  capacity: 400,
  audience: 'university',
  breakMinutes: 15,
  checkInOpensBefore: 30,
  checkInCloses: '30',
  checkOutOpens: 'any',
  checkOutClosesAfter: 30,
  leadStudentId: '2022-BBA-041',
  university: 'Sample University, Lahore',
  department: 'Business Administration',
  facultyName: 'Dr. Sana Malik',
  facultyEmail: 'sana.malik@university.edu.pk',
  ...o,
});

describe('QCI open event rules', () => {
  it('accepts a complete future event', () => {
    expect(
      openEventErrors(base(), '2026-12-01', 'lead@university.edu.pk'),
    ).toEqual([]);
  });

  it('uses the design wording for each problem', () => {
    const e = openEventErrors(
      base({
        title: '',
        eventDate: '2026-11-20',
        endTime: '08:00',
        locationPin: 'lahore',
        capacity: 501,
        breakMinutes: -1,
        leadStudentId: '',
        facultyEmail: 'LEAD@university.edu.pk',
        sdgs: [1, 2, 3, 4, 5, 6],
        hostEmail: 'bad',
      }),
      '2026-12-01',
      'lead@university.edu.pk',
    );
    expect(e).toEqual(
      expect.arrayContaining([
        'Enter the event title, type, date and venue.',
        'Open events are created before they happen. For work already completed, use the Quick Impact Log.',
        'Choose an end time after the start time on the same day.',
        'Pin the venue on the map. Check-in uses the pin to confirm students are on site.',
        'Choose up to 5 SDGs.',
        'Enter a valid host email, or leave it empty.',
        'Capacity must be a whole number between 2 and 500.',
        'Break minutes must be a whole number shorter than the event.',
        'Enter your student ID.',
        'The coordinating faculty email cannot be a participant’s email.',
      ]),
    );
  });

  it('an online event needs no map pin; "Other" needs a description', () => {
    expect(
      openEventErrors(
        base({ online: true, locationPin: '' }),
        '2026-12-01',
        'x@y.pk',
      ),
    ).toEqual([]);
    expect(
      openEventErrors(
        base({ activityType: 'Other service activity' }),
        '2026-12-01',
        'x@y.pk',
      ),
    ).toEqual(['Describe the activity type for “Other”.']);
  });

  it('works out the check-in and check-out windows', () => {
    expect(attendanceWindows(base())).toEqual({
      inOpen: 510,
      inClose: 570,
      outOpen: null,
      outClose: 750,
    });
    expect(
      attendanceWindows(base({ checkInCloses: 'end', checkOutOpens: '15' })),
    ).toEqual({
      inOpen: 510,
      inClose: 720,
      outOpen: 705,
      outClose: 750,
    });
  });

  it('uses Pakistan time for today and event instants', () => {
    expect(pktToday(new Date('2026-12-01T20:00:00Z'))).toBe('2026-12-02');
    expect(new Date(pktInstant('2026-12-05', '12:00')).toISOString()).toBe(
      '2026-12-05T07:00:00.000Z',
    );
  });

  it('makes 8-character codes without look-alike characters', () => {
    const code = newJoinCode();
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });

  it('blocks registration until endorsed, when full, after the end, or outside the university', () => {
    const now = Date.parse('2026-12-03T10:00:00Z');
    const r = (o: Partial<Parameters<typeof registrationBlock>[0]>) =>
      registrationBlock({
        stage: 'open',
        eventDate: '2026-12-05',
        endTime: '12:00',
        capacity: 3,
        registered: 1,
        audience: 'university',
        eventUniversity: 'Sample University, Lahore',
        studentUniversity: ' sample university,  lahore ',
        now,
        ...o,
      });
    expect(r({})).toBeNull();
    expect(r({ stage: 'endorse' })).toBe(
      'Registration opens once faculty endorses the event.',
    );
    expect(r({ registered: 3 })).toBe('This event is full.');
    expect(r({ now: Date.parse('2026-12-05T07:01:00Z') })).toBe(
      'This event has already ended.',
    );
    expect(r({ studentUniversity: 'Other University' })).toBe(
      'This event is open to students of Sample University, Lahore only.',
    );
    expect(r({ audience: 'any', studentUniversity: '' })).toBeNull();
    expect(r({ stage: 'live' })).toBe(
      'Registration for this event has closed.',
    );
  });
});
