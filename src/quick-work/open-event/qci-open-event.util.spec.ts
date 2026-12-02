import {
  QCI_FLAG,
  attendanceFlags,
  closeRecordErrors,
  creditedWindow,
  hostCodeHash,
  personStatus,
  reviewSampleSize,
  attendanceWindows,
  checkInUnlockAt,
  clock12,
  creditedMinutes,
  deviceHash,
  distanceMeters,
  liveCodeFor,
  liveCodeMatches,
  liveCodeNow,
  newJoinCode,
  openEventErrors,
  pktInstant,
  pktToday,
  qciEndedStage,
  qciPreOpen,
  qciTrail,
  registrationBlock,
  scanWindowError,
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
    expect(r({ stage: 'rejected' })).toBe(
      'Faculty did not endorse this event, so registration will not open.',
    );
  });

  it('a rejected event is pre-open (no join code, no roster) and never counts as ended', () => {
    expect(
      ['draft', 'endorse', 'rejected'].map((s) => qciPreOpen(s as never)),
    ).toEqual([true, true, true]);
    expect(qciPreOpen('open')).toBe(false);
    expect(qciEndedStage('rejected')).toBe(false);
    expect(qciEndedStage('live')).toBe(false);
    expect(qciEndedStage('proof')).toBe(true);
    expect(
      qciTrail(
        [{ action: 'rejected', at: '2026-12-02T08:00:00Z', note: 'x' }],
        {
          lead: 'Ayesha',
          faculty: 'Dr. Sana',
          host: '',
        },
      ),
    ).toEqual([
      {
        who: 'Dr. Sana',
        what: 'did not endorse the event',
        at: '2026-12-02T08:00:00Z',
      },
    ]);
  });
});

describe('phase 2: live check-in rules', () => {
  // 2026-12-05 in Pakistan time (UTC+5): 09:00 PKT is 04:00 UTC.
  const at = (hhmm: string) => Date.parse(`2026-12-05T${hhmm}:00+05:00`);

  it('live code: six digits, changes every 30 s, accepts the previous code, rejects others', () => {
    const t = at('09:10');
    const { code, secondsLeft } = liveCodeNow('secret-a', t);
    expect(code).toMatch(/^\d{6}$/);
    expect(secondsLeft).toBeGreaterThanOrEqual(1);
    expect(secondsLeft).toBeLessThanOrEqual(30);
    expect(liveCodeMatches('secret-a', code, t)).toBe(true);
    expect(
      liveCodeMatches('secret-a', ` ${code.slice(0, 3)} ${code.slice(3)} `, t),
    ).toBe(true);
    expect(liveCodeMatches('secret-a', code, t + 30_000)).toBe(true);
    expect(liveCodeMatches('secret-a', code, t + 60_000)).toBe(false);
    expect(liveCodeMatches('secret-b', code, t)).toBe(
      liveCodeFor('secret-b', Math.floor(t / 30000)) === code,
    );
    expect(liveCodeMatches('', code, t)).toBe(false);
    expect(liveCodeMatches('secret-a', 'abc', t)).toBe(false);
  });

  it('distance from the venue pin, in metres', () => {
    expect(distanceMeters('31.4705,74.409', 31.4705, 74.409)).toBe(0);
    const d = distanceMeters('31.4705,74.409', 31.4714, 74.409);
    expect(d).toBeGreaterThan(90);
    expect(d).toBeLessThan(110);
    expect(distanceMeters('bad', 31, 74)).toBeNull();
    expect(distanceMeters('31.4705,74.409', Number.NaN, 74)).toBeNull();
  });

  it('check-in and check-out windows, in the design wording', () => {
    const v = base(); // 09:00–12:00, in from 08:30 to 09:30, out any time until 12:30
    expect(checkInUnlockAt(v)).toBe(at('08:30'));
    expect(scanWindowError(v, 'in', at('08:29'))).toBe(
      'Check-in opens at 8:30 AM.',
    );
    expect(scanWindowError(v, 'in', at('08:30'))).toBeNull();
    expect(scanWindowError(v, 'in', at('09:31'))).toBe(
      'Check-in closed at 9:30 AM.',
    );
    expect(scanWindowError(v, 'out', at('09:00'))).toBeNull();
    expect(scanWindowError(v, 'out', at('12:31'))).toBe(
      'Check-out closed at 12:30 PM.',
    );
    const late = base({ checkOutOpens: '30' });
    expect(scanWindowError(late, 'out', at('11:00'))).toBe(
      'Check-out opens at 11:30 AM.',
    );
    expect(
      scanWindowError(base(), 'in', Date.parse('2026-12-06T09:00:00+05:00')),
    ).toBe('Check-in closed at 9:30 AM.');
    expect(clock12(0)).toBe('12:00 AM');
    expect(clock12(12 * 60 + 5)).toBe('12:05 PM');
  });

  it('credited minutes: inside the event, less the break, capped, nothing without check-out', () => {
    const v = base(); // break 15
    expect(creditedMinutes(v, at('08:40'), at('12:20'))).toBe(180 - 15);
    expect(creditedMinutes(v, at('09:20'), at('11:00'))).toBe(100 - 15);
    expect(creditedMinutes(v, at('09:20'), null)).toBe(0);
    expect(creditedMinutes(v, at('11:00'), at('10:00'))).toBe(0);
    const long = base({
      startTime: '07:00',
      endTime: '19:00',
      breakMinutes: 0,
    });
    expect(creditedMinutes(long, at('07:00'), at('19:00'))).toBe(9 * 60);
  });

  it('flags: manual, no check-out after the end, GPS, shared phone, walk-in', () => {
    const r = {
      checkInAt: new Date(at('09:00')),
      checkOutAt: null,
      checkInMode: 'qr',
      checkInGpsOk: false,
      sharedDevice: true,
      walkIn: true,
    };
    expect(attendanceFlags(r, { online: false, ended: false })).toEqual([
      QCI_FLAG.gps,
      QCI_FLAG.device,
      QCI_FLAG.walk,
    ]);
    expect(
      attendanceFlags(
        { ...r, checkInMode: 'manual', sharedDevice: false, walkIn: false },
        { online: false, ended: true },
      ),
    ).toEqual([QCI_FLAG.manual, QCI_FLAG.noOut]);
    expect(
      attendanceFlags(
        {
          ...r,
          checkInMode: 'lead',
          checkInGpsOk: null,
          sharedDevice: false,
          walkIn: false,
          checkOutAt: new Date(),
        },
        { online: false, ended: true },
      ),
    ).toEqual([]);
    expect(
      attendanceFlags(
        { ...r, checkInAt: null },
        { online: false, ended: true },
      ),
    ).toEqual([]);
    expect(
      attendanceFlags(
        { ...r, sharedDevice: false, walkIn: false },
        { online: true, ended: false },
      ),
    ).toEqual([]);
  });

  it('device hash: stable, one-way, ignores junk ids', () => {
    const a = deviceHash('abcdefghijklmnop1234');
    expect(a).toMatch(/^[0-9a-f]{40}$/);
    expect(deviceHash('abcdefghijklmnop1234')).toBe(a);
    expect(deviceHash('abcdefghijklmnop1235')).not.toBe(a);
    expect(deviceHash('short')).toBe('');
    expect(deviceHash('has spaces in it 123456')).toBe('');
  });
});

describe('phase 3: record, review and credit rules', () => {
  const at = (hhmm: string) => Date.parse(`2026-12-05T${hhmm}:00+05:00`);
  const p = (o: Partial<Parameters<typeof personStatus>[0]> = {}) => ({
    checkInAt: new Date(at('09:00')),
    checkOutAt: new Date(at('12:00')),
    isLead: false,
    hasProof: true,
    flags: [] as string[],
    leadDecision: '',
    facultyRejected: false,
    ...o,
  });

  it('status after the event: no-show, rejected, no proof, verified, flagged, cleared', () => {
    expect(personStatus(p({ checkInAt: null }), true)).toBe('noshow');
    expect(personStatus(p({ leadDecision: 'rejected' }), true)).toBe(
      'rejected',
    );
    expect(personStatus(p({ facultyRejected: true }), true)).toBe('rejected');
    expect(personStatus(p({ hasProof: false }), true)).toBe('noproof');
    expect(personStatus(p(), true)).toBe('verified');
    expect(personStatus(p({ flags: [QCI_FLAG.gps] }), true)).toBe('flagged');
    expect(
      personStatus(
        p({ flags: [QCI_FLAG.gps], leadDecision: 'approved' }),
        true,
      ),
    ).toBe('cleared');
    expect(personStatus(p({ checkOutAt: null }), false)).toBe('onsite');
  });

  it('review sample: 10% of auto-verified, at least ten, never more than there are', () => {
    expect(reviewSampleSize(0)).toBe(0);
    expect(reviewSampleSize(6)).toBe(6);
    expect(reviewSampleSize(40)).toBe(10);
    expect(reviewSampleSize(350)).toBe(35);
  });

  it('closing the record: design wording, in order', () => {
    const ok = {
      summary: 'We planted 600 saplings.',
      evidenceCount: 1,
      evidenceWithoutCaption: 0,
      peopleReached: 350,
      peopleTarget: 400,
      flaggedWaiting: 0,
      consent: true,
      honest: true,
    };
    expect(closeRecordErrors(ok)).toEqual([]);
    expect(
      closeRecordErrors({
        ...ok,
        summary: ' ',
        evidenceCount: 0,
        peopleReached: -1,
        peopleTarget: 0,
        flaggedWaiting: 3,
        consent: false,
      }),
    ).toEqual([
      'Describe what the group did.',
      'Attach at least one event photo or document.',
      'People reached must be a non-negative whole number.',
      'People target must be a whole number of 1 or more, or leave it empty.',
      'Clear or reject every flagged student: 3 still waiting.',
      'Confirm evidence consent and the attendance declaration.',
    ]);
    expect(closeRecordErrors({ ...ok, evidenceWithoutCaption: 1 })).toEqual([
      'Add a short caption to each evidence file.',
    ]);
    expect(
      closeRecordErrors({ ...ok, peopleReached: null, peopleTarget: null }),
    ).toEqual([]);
  });

  it('credited window for the Quick Impact Log matches the credited minutes', () => {
    const v = base(); // 09:00–12:00, break 15
    expect(creditedWindow(v, at('08:40'), at('12:20'))).toEqual({
      startTime: '09:00',
      endTime: '12:00',
      minutes: 165,
    });
    expect(creditedWindow(v, at('09:20'), at('11:00'))).toEqual({
      startTime: '09:20',
      endTime: '11:00',
      minutes: 85,
    });
    const long = base({
      startTime: '07:00',
      endTime: '19:00',
      breakMinutes: 0,
    });
    expect(creditedWindow(long, at('07:00'), at('19:00'))).toEqual({
      startTime: '07:00',
      endTime: '16:00',
      minutes: 540,
    });
    expect(creditedWindow(v, at('11:00'), at('10:00'))).toBeNull();
  });

  it('host code hash: tied to the link, ignores spaces, never the plain code', () => {
    const t = 'a'.repeat(48);
    expect(hostCodeHash(t, '123 456')).toBe(hostCodeHash(t, '123456'));
    expect(hostCodeHash(t, '123456')).not.toBe(
      hostCodeHash('b'.repeat(48), '123456'),
    );
    expect(hostCodeHash(t, '123456')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('duplicate photo is flagged', () => {
    expect(
      attendanceFlags(
        {
          checkInAt: new Date(at('09:00')),
          checkOutAt: new Date(at('12:00')),
          checkInMode: 'qr',
          checkInGpsOk: true,
          sharedDevice: false,
          walkIn: false,
          dupPhoto: true,
        },
        { online: false, ended: true },
      ),
    ).toEqual([QCI_FLAG.dup]);
  });
});

describe('design review fixes', () => {
  it('the host email cannot be the lead’s own email; it may be the faculty’s', () => {
    const msg = 'The host email must be the host organisation’s, not yours.';
    const fac = base({ host: 'Green Society', hostEmail: 'Sana@Uni.example' });
    expect(
      openEventErrors(
        { ...fac, facultyEmail: 'sana@uni.example' },
        '2026-12-01',
        'lead@university.edu.pk',
      ),
    ).not.toContain(msg);
    expect(
      openEventErrors(
        base({ host: 'Green Society', hostEmail: 'lead@university.edu.pk' }),
        '2026-12-01',
        'LEAD@university.edu.pk',
      ),
    ).toContain(msg);
    expect(
      openEventErrors(
        base({ host: 'Green Society', hostEmail: 'info@green.example' }),
        '2026-12-01',
        'lead@university.edu.pk',
      ),
    ).not.toContain(msg);
  });

  it('record trail: design wording, newest first, notes never included', () => {
    const t = qciTrail(
      [
        { action: 'created', at: '2026-12-01T04:00:00Z' },
        { action: 'sent', at: '2026-12-01T04:01:00Z' },
        { action: 'returned', at: '2026-12-01T05:00:00Z', note: 'private' },
        { action: 'endorsed', at: '2026-12-01T06:00:00Z' },
        {
          action: 'checkout-extended',
          at: '2026-12-02T07:00:00Z',
          note: '12:45 PM',
        },
        { action: 'host-confirmed', at: '2026-12-03T07:00:00Z' },
        { action: 'ciel-approved', at: '2026-12-04T07:00:00Z' },
        { action: 'unknown', at: '2026-12-04T08:00:00Z' },
      ],
      {
        lead: 'Ayesha Khan',
        faculty: 'Dr. Sana Malik',
        host: 'Clean Ravi Trust',
        credited: { students: 3, minutes: 405 },
      },
    );
    expect(t.map((x) => `${x.who} ${x.what}`)).toEqual([
      'CIEL PK gave final approval; 6.75 person-hours credited to 3 students',
      'Clean Ravi Trust confirmed the event with a one-time code',
      'Ayesha Khan extended check-out to 12:45 PM',
      'Dr. Sana Malik endorsed the event; registration opened',
      'Dr. Sana Malik sent the event back to the lead',
      'Ayesha Khan asked faculty to endorse the event',
      'Ayesha Khan created the event',
    ]);
    expect(JSON.stringify(t)).not.toContain('private');
  });
});
