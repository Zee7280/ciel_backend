/* eslint-disable @typescript-eslint/require-await -- in-memory repository fakes */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { QciOpenEventService } from './qci-open-event.service';
import type {
  QciOpenEvent,
  QciOpenEventRegistration,
} from './qci-open-event.entity';

type Row = Record<string, unknown>;

/** Tiny in-memory stand-ins for the two repositories and the user repository. */
function setup() {
  const events: Row[] = [];
  const regs: Row[] = [];
  const users: Row[] = [
    {
      id: 'lead',
      name: 'Ayesha Khan',
      email: 'ayesha@uni.edu.pk',
      role: 'student',
      university: 'Sample University',
      department: 'Business',
      registrationNumber: '2022-BBA-041',
    },
    {
      id: 'fac',
      name: 'Dr. Sana Malik',
      email: 'sana@uni.edu.pk',
      role: 'faculty',
      status: 'active',
    },
    {
      id: 's1',
      name: 'Bilal Ahmed',
      email: 'bilal@uni.edu.pk',
      role: 'student',
      university: 'Sample University',
      department: 'CS',
      registrationNumber: '2023-CS-118',
      phone: '+92 300 0000000',
    },
    {
      id: 's2',
      name: 'Other Uni',
      email: 'x@other.edu.pk',
      role: 'student',
      university: 'Other University',
    },
    {
      id: 's3',
      name: 'Hira',
      email: 'hira@uni.edu.pk',
      role: 'student',
      university: 'Sample University',
    },
  ];
  const match = (row: Row, where: Row) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  let n = 0;
  const eventRepo = {
    create: (o: Row) => ({ history: [], sdgs: [], stage: 'draft', ...o }),
    save: jest.fn(async (o: Row) => {
      if (!o.id) o.id = `e${++n}`;
      const i = events.findIndex((e) => e.id === o.id);
      if (i >= 0) events[i] = { ...events[i], ...o };
      else events.push({ ...o });
      return { ...events.find((e) => e.id === o.id) };
    }),
    findOne: async ({ where }: { where: Row }) => {
      const e = events.find((x) => match(x, where));
      return e ? { ...e } : null;
    },
    find: async ({ where }: { where: Row }) =>
      events.filter((x) => match(x, where)).map((e) => ({ ...e })),
    findByIds: async (ids: string[]) =>
      events.filter((e) => ids.includes(e.id as string)),
    exist: async () => false,
    count: async ({ where }: { where: Row }) =>
      events.filter((x) => match(x, where)).length,
    delete: async ({ id }: Row) =>
      events.splice(
        events.findIndex((e) => e.id === id),
        1,
      ),
    createQueryBuilder: () => {
      const st: Row = {};
      const qb = {
        update: () => qb,
        set: (v: Row) => ((st.set = v), qb),
        setParameter: (_k: string, v: string) => ((st.entry = v), qb),
        where: (_: string, p: Row) => ((st.id = p.id), qb),
        andWhere: (_: string, p: Row) => ((st.from = p.from ?? p.stage), qb),
        execute: async () => {
          const e = events.find((x) => x.id === st.id && x.stage === st.from);
          if (!e) return { affected: 0 };
          for (const [k, v] of Object.entries(st.set as Row)) {
            e[k] =
              typeof v === 'function'
                ? [
                    ...((e[k] as unknown[]) ?? []),
                    ...(JSON.parse(st.entry as string) as unknown[]),
                  ]
                : v;
          }
          return { affected: 1 };
        },
      };
      return qb;
    },
  };
  const regRepo: Record<string, unknown> = {
    count: async ({ where }: { where: Row }) =>
      regs.filter((x) => match(x, where)).length,
    findOne: async ({ where }: { where: Row }) =>
      regs.find((x) => match(x, where)) ?? null,
    find: async ({ where }: { where: Row }) =>
      regs.filter((x) => match(x, where)),
    upsert: async (row: Row) => {
      const i = regs.findIndex(
        (r) =>
          r.eventId === row.eventId && r.studentUserId === row.studentUserId,
      );
      if (i >= 0) regs[i] = { ...regs[i], ...row };
      else
        regs.push({
          id: `r${regs.length + 1}`,
          registeredAt: new Date(),
          walkIn: false,
          ...row,
        });
    },
    update: async (where: Row, patch: Row) =>
      regs
        .filter((r) => match(r, where))
        .forEach((r) => Object.assign(r, patch)),
    save: async (r: Row) => r,
    createQueryBuilder: () => {
      let ids: string[] = [];
      const qb = {
        select: () => qb,
        addSelect: () => qb,
        where: (_: string, p: { ids: string[] }) => ((ids = p.ids), qb),
        andWhere: () => qb,
        groupBy: () => qb,
        getRawMany: async () =>
          ids.map((id) => ({
            eventId: id,
            n: String(
              regs.filter((r) => r.eventId === id && r.status === 'registered')
                .length,
            ),
          })),
      };
      return qb;
    },
  };
  // Transactions run inline; the row lock returns the event's current stage and capacity.
  regRepo.manager = {
    transaction: async (fn: (em: unknown) => Promise<unknown>) =>
      fn({
        query: async (_sql: string, [id]: string[]) =>
          events
            .filter((e) => e.id === id)
            .map((e) => ({ stage: e.stage, capacity: e.capacity })),
        getRepository: () => regRepo,
      }),
  };
  const userRepo = {
    findOne: async ({ where }: { where: Row }) =>
      users.find((u) => u.id === where.id) ?? null,
    createQueryBuilder: () => {
      let email = '';
      const qb = {
        where: (_: string, p: { email: string }) => ((email = p.email), qb),
        andWhere: () => qb,
        getOne: async () =>
          users.find((u) => u.email === email && u.role === 'faculty') ?? null,
      };
      return qb;
    },
  };
  const notifications = {
    createNotification: jest.fn().mockResolvedValue(undefined),
  };
  const mail = {
    sendQciOpenEventEndorsementRequest: jest.fn().mockResolvedValue(undefined),
  };
  const service = new QciOpenEventService(
    eventRepo as never,
    regRepo as never,
    userRepo as never,
    mail as never,
    notifications as never,
  );
  return { service, events, regs, notifications, mail };
}

const future = () => {
  const d = new Date(Date.now() + 5 * 86400000 + 5 * 3600000);
  return d.toISOString().slice(0, 10);
};
const complete = () => ({
  title: 'Campus Tree Plantation Drive',
  activityType: 'Tree plantation drive',
  eventDate: future(),
  startTime: '09:00',
  endTime: '12:00',
  location: 'University main lawn',
  locationPin: '31.4705,74.409',
  radiusMeters: 150,
  sdgs: [15],
  capacity: 3,
  audience: 'university' as const,
  breakMinutes: 15,
  checkInOpensBefore: 30,
  checkInCloses: '30',
  checkOutOpens: 'any',
  checkOutClosesAfter: 30,
  facultyName: 'Dr. Sana Malik',
  facultyEmail: ' SANA@uni.edu.pk ',
});

describe('QciOpenEventService (phase 1: create → endorse → register)', () => {
  it('creates a draft from the lead profile and keeps the join code hidden until endorsed', async () => {
    const { service } = setup();
    const view = await service.createDraft({ id: 'lead' }, complete());
    expect(view.event.stage).toBe('draft');
    expect(view.event.joinCode).toBeNull();
    expect(view.event.university).toBe('Sample University');
    expect(view.event).not.toHaveProperty('facultyEmail');
  });

  it('finishes the faculty email and notification before answering (serverless-safe); a mail failure still sends', async () => {
    const { service, mail, notifications } = setup();
    const done: string[] = [];
    mail.sendQciOpenEventEndorsementRequest.mockImplementation(
      () =>
        new Promise((r) =>
          setTimeout(() => (done.push('mail'), r(undefined)), 20),
        ),
    );
    notifications.createNotification.mockImplementation(
      () =>
        new Promise((r) =>
          setTimeout(() => (done.push('notice'), r(undefined)), 20),
        ),
    );
    const d = await service.createDraft({ id: 'lead' }, complete());
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    expect(done.sort()).toEqual(['mail', 'notice']);
    // A failing mail server does not undo or block the send.
    const two = setup();
    two.mail.sendQciOpenEventEndorsementRequest.mockRejectedValue(
      new Error('smtp down'),
    );
    const d2 = await two.service.createDraft({ id: 'lead' }, complete());
    const sent = await two.service.sendToFaculty({ id: 'lead' }, d2.event.id);
    expect(sent.event.stage).toBe('endorse');
  });

  it('sends only a complete event to a registered faculty account, then only that faculty can endorse', async () => {
    const { service, mail } = setup();
    const draft = await service.createDraft(
      { id: 'lead' },
      { ...complete(), title: '' },
    );
    await expect(
      service.sendToFaculty({ id: 'lead' }, draft.event.id),
    ).rejects.toBeInstanceOf(BadRequestException);
    await service.saveDraft({ id: 'lead' }, draft.event.id, {
      title: 'Campus Tree Plantation Drive',
      facultyEmail: 'nobody@uni.edu.pk',
    });
    await expect(
      service.sendToFaculty({ id: 'lead' }, draft.event.id),
    ).rejects.toThrow('no active CIEL PK faculty account');
    await service.saveDraft({ id: 'lead' }, draft.event.id, {
      facultyEmail: 'Sana@uni.edu.pk',
    });
    const sent = await service.sendToFaculty({ id: 'lead' }, draft.event.id);
    expect(sent.event.stage).toBe('endorse');
    expect(mail.sendQciOpenEventEndorsementRequest).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'sana@uni.edu.pk' }),
    );
    // Not editable while with faculty; another student cannot touch it.
    await expect(
      service.saveDraft({ id: 'lead' }, draft.event.id, { title: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.saveDraft({ id: 's1' }, draft.event.id, { title: 'x' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.getForFaculty({ id: 's1' }, draft.event.id),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('send back needs a note and returns the event to draft; endorsing opens registration with the lead on the roster', async () => {
    const { service, regs } = setup();
    const d = await service.createDraft({ id: 'lead' }, complete());
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    await expect(
      service.endorse({ id: 'fac' }, d.event.id, {
        action: 'return',
        note: '   ',
      }),
    ).rejects.toThrow('Add a short note so the lead knows what to change.');
    const back = await service.endorse({ id: 'fac' }, d.event.id, {
      action: 'return',
      note: 'Please add the host email',
    });
    expect(back.event.stage).toBe('draft');
    expect(
      (await service.getDraftFields({ id: 'lead' }, d.event.id)).facultyNote,
    ).toBe('Please add the host email');
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    const open = await service.endorse({ id: 'fac' }, d.event.id, {
      action: 'endorse',
    });
    expect(open.event.stage).toBe('open');
    expect(regs).toEqual([
      expect.objectContaining({
        studentUserId: 'lead',
        isLead: true,
        status: 'registered',
      }),
    ]);
    const lead = await service.getForStudent({ id: 'lead' }, d.event.id);
    expect(lead.event.joinCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });

  it('students register with consent, within capacity and the university rule; the roster hides contact details', async () => {
    const { service } = setup();
    const d = await service.createDraft({ id: 'lead' }, complete());
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    await service.endorse({ id: 'fac' }, d.event.id, { action: 'endorse' });
    const code = (await service.getForStudent({ id: 'lead' }, d.event.id)).event
      .joinCode!;
    const preview = await service.joinPreview({ id: 's1' }, code.toLowerCase());
    expect(preview.registration).toBeNull();
    expect(preview.me?.phone).toBe('+92 300 0000000');
    await expect(
      service.register({ id: 's1' }, code, { consent: false }),
    ).rejects.toThrow('Agree to the attendance');
    await expect(
      service.register({ id: 's2' }, code, { consent: true }),
    ).rejects.toThrow('open to students of Sample University only');
    const mine = await service.register({ id: 's1' }, code, { consent: true });
    expect(mine.registration).not.toBeNull();
    await service.register({ id: 's3' }, code, { consent: true });
    // Capacity 3: lead + 2 students.
    await expect(
      service.register({ id: 's2' }, code, { consent: true }),
    ).rejects.toThrow('This event is full.');
    const lead = await service.getForStudent({ id: 'lead' }, d.event.id);
    if (lead.role !== 'lead') throw new Error('expected the lead view');
    expect(lead.registered).toBe(3);
    expect(lead.roster[0]).toEqual(expect.objectContaining({ isLead: true }));
    for (const row of lead.roster) {
      expect(row).not.toHaveProperty('email');
      expect(row).not.toHaveProperty('phone');
    }
    const cancelled = await service.cancelRegistration(
      { id: 's1' },
      d.event.id,
    );
    expect(cancelled.registration).toBeNull();
    expect(cancelled.spotsLeft).toBe(1);
    await expect(
      service.cancelRegistration({ id: 'lead' }, d.event.id),
    ).rejects.toThrow('lead stays on the roster');
  });

  it('stage changes are conditional: a withdraw racing an endorsement loses; a past event cannot be endorsed', async () => {
    const { service, events } = setup();
    const d = await service.createDraft({ id: 'lead' }, complete());
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    events[0].stage = 'open'; // faculty endorsed a moment earlier
    await expect(service.withdraw({ id: 'lead' }, d.event.id)).rejects.toThrow(
      'Only an event waiting for endorsement',
    );
    events[0].stage = 'endorse';
    events[0].eventDate = '2020-01-01';
    await expect(
      service.endorse({ id: 'fac' }, d.event.id, { action: 'endorse' }),
    ).rejects.toThrow('The event date has passed');
    const back = await service.endorse({ id: 'fac' }, d.event.id, {
      action: 'return',
      note: 'Please pick a new date',
    });
    expect(back.event.stage).toBe('draft');
    expect(
      (events[0].history as Array<{ action: string }>).map((h) => h.action),
    ).toEqual(['created', 'sent', 'returned']);
  });

  it('a draft join code does not work and an unregistered student cannot open the event page', async () => {
    const { service, events } = setup();
    const d = await service.createDraft({ id: 'lead' }, complete());
    const code = events[0].joinCode as string;
    await expect(service.joinPreview({ id: 's1' }, code)).rejects.toThrow(
      'not active yet',
    );
    await expect(
      service.getForStudent({ id: 's1' }, d.event.id),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('QciOpenEventService: faculty decides from the email link (no sign-in)', () => {
  const tokenOf = (mail: { sendQciOpenEventEndorsementRequest: jest.Mock }) =>
    (
      mail.sendQciOpenEventEndorsementRequest.mock.calls.at(-1) as [
        { token: string },
      ]
    )[0].token;

  it('each send emails a fresh 48-hex link; the page shows the event (no emails) and endorsing opens registration as that faculty', async () => {
    const { service, mail, events, regs } = setup();
    const d = await service.createDraft({ id: 'lead' }, complete());
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    const token = tokenOf(mail);
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    const page = await service.endorseLinkView(token.toUpperCase());
    expect(page.stage).toBe('endorse');
    expect(page.event?.title).toBe('Campus Tree Plantation Drive');
    expect(page.event?.joinCode).toBeNull();
    expect(JSON.stringify(page)).not.toMatch(/sana@uni|ayesha@uni/i);
    const done = await service.endorseLinkDecide(token, { action: 'endorse' });
    expect(done).toMatchObject({
      stage: 'open',
      outcome: 'endorsed',
      event: null,
    });
    expect(events[0].endorsedByUserId).toBe('fac');
    expect(regs).toEqual([
      expect.objectContaining({ studentUserId: 'lead', isLead: true }),
    ]);
    // The link now only says what happened, and cannot act twice.
    await expect(
      service.endorseLinkDecide(token, { action: 'reject', note: 'x' }),
    ).rejects.toThrow('not waiting for endorsement');
  });

  it('ask for changes needs a note and returns a draft; the resend gets a new link and the old one stops working', async () => {
    const { service, mail, notifications } = setup();
    const d = await service.createDraft({ id: 'lead' }, complete());
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    const first = tokenOf(mail);
    await expect(
      service.endorseLinkDecide(first, { action: 'return', note: ' ' }),
    ).rejects.toThrow('Add a short note so the lead knows what to change.');
    const back = await service.endorseLinkDecide(first, {
      action: 'return',
      note: 'Please move it to Saturday',
    });
    expect(back).toMatchObject({
      stage: 'draft',
      outcome: 'returned',
      note: 'Please move it to Saturday',
    });
    expect(notifications.createNotification).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ title: 'Open event sent back' }),
    );
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    const second = tokenOf(mail);
    expect(second).not.toBe(first);
    await expect(service.endorseLinkView(first)).rejects.toThrow('not valid');
    expect((await service.endorseLinkView(second)).stage).toBe('endorse');
  });

  it('reject needs a reason and is final: no resend, no join, the lead is told why and may delete it', async () => {
    const { service, mail, events, notifications, regs } = setup();
    const d = await service.createDraft({ id: 'lead' }, complete());
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    const token = tokenOf(mail);
    await expect(
      service.endorseLinkDecide(token, { action: 'reject' }),
    ).rejects.toThrow('Add a short reason so the lead knows why.');
    const out = await service.endorseLinkDecide(token, {
      action: 'reject',
      note: 'Not a university activity',
    });
    expect(out).toMatchObject({
      stage: 'rejected',
      outcome: 'rejected',
      note: 'Not a university activity',
    });
    expect(regs).toEqual([]);
    expect(notifications.createNotification).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ title: 'Open event not endorsed' }),
    );
    const told = (
      notifications.createNotification.mock.calls as Array<
        [string, { title: string; message: string }]
      >
    ).find((c) => c[1].title === 'Open event not endorsed');
    expect(told?.[1].message).toContain('Not a university activity');
    const lead = await service.getForStudent({ id: 'lead' }, d.event.id);
    if (lead.role !== 'lead') throw new Error('expected the lead view');
    expect(lead.event.stage).toBe('rejected');
    expect(lead.event.joinCode).toBeNull();
    expect(lead.facultyNote).toBe('Not a university activity');
    expect(lead.trail?.[0]).toMatchObject({
      who: 'Dr. Sana Malik',
      what: 'did not endorse the event',
    });
    await expect(
      service.sendToFaculty({ id: 'lead' }, d.event.id),
    ).rejects.toThrow('already been sent');
    await expect(
      service.saveDraft({ id: 'lead' }, d.event.id, { title: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.joinPreview({ id: 's1' }, events[0].joinCode as string),
    ).rejects.toThrow('did not endorse');
    expect(await service.deleteDraft({ id: 'lead' }, d.event.id)).toEqual({
      deleted: true,
    });
  });

  it('the dashboard can reject too; a bad or unknown link, or an inactive faculty account, decides nothing', async () => {
    const { service, mail, events } = setup();
    const d = await service.createDraft({ id: 'lead' }, complete());
    await service.sendToFaculty({ id: 'lead' }, d.event.id);
    const token = tokenOf(mail);
    await expect(service.endorseLinkView('nope')).rejects.toThrow('not valid');
    await expect(
      service.endorseLinkDecide('a'.repeat(48), { action: 'endorse' }),
    ).rejects.toThrow('not valid');
    events[0].facultyEmail = 'gone@uni.edu.pk';
    await expect(
      service.endorseLinkDecide(token, { action: 'endorse' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(events[0].stage).toBe('endorse');
    events[0].facultyEmail = 'sana@uni.edu.pk';
    const v = await service.endorse({ id: 'fac' }, d.event.id, {
      action: 'reject',
      note: 'Duplicate of last week’s drive',
    });
    expect(v.event.stage).toBe('rejected');
    expect(v.facultyNote).toBe('Duplicate of last week’s drive');
    expect((await service.endorseLinkView(token)).outcome).toBe('rejected');
  });
});

export type _Unused = QciOpenEvent | QciOpenEventRegistration;
