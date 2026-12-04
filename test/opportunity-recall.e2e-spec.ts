import {
  bootHarness,
  Harness,
  E2eUser,
  studentPayload,
  uniq,
} from './e2e/harness';
import { adminApprove, adminQueueIds, verifyToken } from './e2e/helpers';
import { UserRole } from '../src/users/enums/user-role.enum';

/**
 * Student opportunity approval flow (CIEL PK workflow, Recall & Edit):
 *  - the student can recall a submitted opportunity from whichever reviewer holds it; review
 *    pauses and that reviewer's emailed link stops working; saving the edit resubmits it;
 *  - a change to what the faculty approved (host, site, scope, dates, hours) goes back to the
 *    faculty (and then the partner), whether it comes after a recall, a revision request or a
 *    direct edit; a contact or title fix keeps the faculty approval.
 * Real Nest app + real Postgres scratch DB, fictional people.
 */
describe('Student opportunity: Recall & Edit and re-approval on material change (real app)', () => {
  let h: Harness;
  let admin: E2eUser;

  beforeAll(async () => {
    h = await bootHarness();
    admin = await h.makeUser(UserRole.SUPER_ADMIN);
  });
  afterAll(async () => {
    await h.app.close();
  });
  beforeEach(() => h.mail.reset());

  type Row = { id?: string; opportunity_id?: string };
  type Body = Row[] | { data?: Row[]; items?: Row[] };
  type Hist = { line: string; action: string; version: number };
  const facultyPending = async (fac: E2eUser): Promise<string[]> => {
    const res = await h
      .as(fac)
      .get(`/faculty/approvals?faculty_email=${encodeURIComponent(fac.email)}`);
    expect(res.status).toBe(200);
    const b = res.body as Body;
    const rows = Array.isArray(b) ? b : (b.data ?? b.items ?? []);
    return rows.map((r) => String(r.id ?? r.opportunity_id));
  };
  const lastHistory = async (id: string): Promise<Hist> => {
    const hist = ((await h.reload(id)).approvalHistory ?? []) as Hist[];
    return hist[hist.length - 1];
  };

  const partnerPayload = (facEmail: string, partnerEmail: string) =>
    studentPayload(facEmail, {
      title: `Recall check ${uniq()}`,
      mode: 'In-person',
      location: {
        city: 'Lahore',
        venue: 'Model Town Library',
        pin: '31.4800,74.3200',
      },
      executing_context: {
        type: 'partner',
        partner: {
          organization_name: 'Sunrise Trust',
          official_email: partnerEmail,
        },
      },
      partner_organization: {
        organization_name: 'Sunrise Trust',
        contact_person: 'Ayesha',
        official_email: partnerEmail,
      },
    });

  const submit = async (
    payloadFor: (facEmail: string) => Record<string, unknown> = (f) =>
      studentPayload(f, { title: `Recall check ${uniq()}` }),
  ) => {
    const student = await h.makeUser(UserRole.STUDENT);
    const fac = await h.makeUser(UserRole.FACULTY);
    const payload = payloadFor(fac.email);
    const r = await h.as(student).post('/student/opportunity').send(payload);
    expect(r.status).toBe(201);
    const id = (r.body as { data: { id: string } }).data.id;
    return { student, fac, payload, id };
  };

  /** The wizard re-sends the whole form on save. */
  const save = (
    student: E2eUser,
    id: string,
    payload: Record<string, unknown>,
  ) => h.as(student).post(`/student/opportunity/${id}`).send(payload);

  const recall = (student: E2eUser | null, id: string, note?: string) =>
    h
      .as(student)
      .post(`/student/opportunity/${id}/recall`)
      .send(note ? { note } : {});

  it('recall while with the faculty: review pauses, the faculty link dies, resubmit goes back to the faculty with a fresh link', async () => {
    const { student, fac, payload, id } = await submit();
    const oldToken = (await h.reload(id)).faculty_verification_token;
    expect(await facultyPending(fac)).toContain(id);

    const r = await recall(student, id, 'Wrong faculty email');
    expect(r.status).toBe(201);
    expect((r.body as { recalled_from: string }).recalled_from).toBe('faculty');
    const o = await h.reload(id);
    expect(o.workflowStage).toBe('revision');
    expect(o.status).toBe('revision');
    expect(o.faculty_verification_token).not.toBe(oldToken);
    expect(await lastHistory(id)).toMatchObject({
      line: 'faculty',
      action: 'recalled',
    });

    // Nobody can act on it while it is with the student.
    expect([400, 404]).toContain((await verifyToken(h, oldToken)).status);
    expect(
      (await h.as(fac).post(`/faculty/approvals/${id}/approve`).send({}))
        .status,
    ).toBe(400);
    expect((await adminApprove(h, admin, id)).status).toBe(400);
    expect(await facultyPending(fac)).not.toContain(id);

    // The student's own list says it is with them because they recalled it (not a reviewer).
    const mine = await h.as(student).get('/student/opportunity/mine');
    expect(mine.status).toBe(200);
    const mineBody = mine.body as
      | Array<{ id: string; currently_with?: string }>
      | { data?: Array<{ id: string; currently_with?: string }> };
    const mineRows = Array.isArray(mineBody) ? mineBody : (mineBody.data ?? []);
    expect(mineRows.find((r) => r.id === id)?.currently_with).toMatch(
      /recalled for editing/,
    );

    // A second recall is harmless.
    const again = await recall(student, id);
    expect(again.status).toBe(201);
    expect((again.body as { already?: boolean }).already).toBe(true);

    h.mail.reset();
    const s = await save(student, id, {
      ...payload,
      title: `${String(payload.title)} (fixed)`,
    });
    expect(s.status).toBe(201);
    expect((s.body as { message: string }).message).toMatch(/resubmitted/i);
    const o2 = await h.reload(id);
    expect(o2.workflowStage).toBe('pending_faculty');
    expect(o2.version).toBe(2);
    expect(o2.faculty_verification_token).not.toBe(oldToken);
    expect(h.mail.of('sendFacultyStudentOpportunityVerification')).toHaveLength(
      1,
    );
    expect(await facultyPending(fac)).toContain(id);
    expect((await verifyToken(h, o2.faculty_verification_token)).status).toBe(
      201,
    );
    expect((await h.reload(id)).workflowStage).toBe('pending_admin');
  });

  it('only the student who submitted it can recall, and only while a reviewer holds it', async () => {
    const { student, fac, id } = await submit();
    const other = await h.makeUser(UserRole.STUDENT);
    expect((await recall(other, id)).status).toBe(403);
    expect((await recall(null, id)).status).toBe(401);
    expect((await h.reload(id)).workflowStage).toBe('pending_faculty');

    const draft = await h
      .as(student)
      .post('/student/opportunity')
      .send({ ...studentPayload(fac.email), draft: true });
    expect(draft.status).toBe(201);
    const draftId = (draft.body as { data: { id: string } }).data.id;
    expect((await recall(student, draftId)).status).toBe(400);

    const token = (await h.reload(id)).faculty_verification_token;
    expect((await verifyToken(h, token)).status).toBe(201);
    expect((await adminApprove(h, admin, id)).status).toBe(201);
    const live = await recall(student, id);
    expect(live.status).toBe(400);
    expect((live.body as { message: string }).message).toMatch(/published/);
    expect((await h.reload(id)).workflowStage).toBe('live');
  });

  it('recall while with the partner: the partner link dies; a corrected partner email goes back to the partner only (faculty approval kept)', async () => {
    const partnerEmail = `host.${uniq()}@e2e.test`;
    const { student, payload, id } = await submit((f) =>
      partnerPayload(f, partnerEmail),
    );
    const o0 = await h.reload(id);
    expect((await verifyToken(h, o0.faculty_verification_token)).status).toBe(
      201,
    );
    const o1 = await h.reload(id);
    expect(o1.workflowStage).toBe('pending_partner');
    const oldPartnerToken = o1.partnerToken;

    expect((await recall(student, id)).status).toBe(201);
    expect(await lastHistory(id)).toMatchObject({
      line: 'partner',
      action: 'recalled',
    });
    expect([400, 404]).toContain(
      (await verifyToken(h, oldPartnerToken)).status,
    );
    expect((await h.reload(id)).facultyApprovalStatus).toBe('approved');

    h.mail.reset();
    const fixedEmail = `host.fixed.${uniq()}@e2e.test`;
    const fixed = partnerPayload('', fixedEmail);
    const s = await save(student, id, {
      ...payload,
      executing_context: fixed.executing_context,
      partner_organization: fixed.partner_organization,
    });
    expect(s.status).toBe(201);
    const o2 = await h.reload(id);
    expect(o2.workflowStage).toBe('pending_partner');
    expect(o2.facultyApprovalStatus).toBe('approved');
    expect(o2.partnerToken).not.toBe(oldPartnerToken);
    expect(h.mail.of('sendFacultyStudentOpportunityVerification')).toHaveLength(
      0,
    );
    const sent = h.mail.of('sendPartnerVerification');
    expect(sent).toHaveLength(1);
    expect(sent[0].args[0]).toBe(fixedEmail);
    expect((await verifyToken(h, o2.partnerToken)).status).toBe(201);
    expect((await h.reload(id)).workflowStage).toBe('pending_admin');
  });

  it('recall while with CIEL PK, no material change: back to CIEL PK, faculty not asked again', async () => {
    const { student, fac, payload, id } = await submit();
    const token = (await h.reload(id)).faculty_verification_token;
    expect((await verifyToken(h, token)).status).toBe(201);
    expect(await adminQueueIds(h, admin)).toContain(id);

    expect((await recall(student, id)).status).toBe(201);
    expect(await adminQueueIds(h, admin)).not.toContain(id);
    expect(await lastHistory(id)).toMatchObject({
      line: 'admin',
      action: 'recalled',
    });

    h.mail.reset();
    const s = await save(student, id, {
      ...payload,
      title: `${String(payload.title)} (clearer title)`,
      student_contact: '+923001112223',
    });
    expect(s.status).toBe(201);
    const o = await h.reload(id);
    expect(o.workflowStage).toBe('pending_admin');
    expect(o.facultyApprovalStatus).toBe('approved');
    expect(h.mail.of('sendFacultyStudentOpportunityVerification')).toHaveLength(
      0,
    );
    expect(await facultyPending(fac)).not.toContain(id);
    expect(await adminQueueIds(h, admin)).toContain(id);
  });

  it('CIEL PK asks for a revision and the student changes the dates: back to the faculty first', async () => {
    const { student, fac, payload, id } = await submit();
    const token = (await h.reload(id)).faculty_verification_token;
    expect((await verifyToken(h, token)).status).toBe(201);
    const rev = await h
      .as(admin)
      .post(`/admin/opportunities/${id}/revise`)
      .send({ reason: 'The dates clash with exams.' });
    expect(rev.status).toBe(201);

    h.mail.reset();
    const timeline = payload.timeline as Record<string, unknown>;
    const s = await save(student, id, {
      ...payload,
      timeline: {
        ...timeline,
        start_date: '2027-03-01',
        end_date: '2027-03-30',
      },
    });
    expect(s.status).toBe(201);
    const o = await h.reload(id);
    expect(o.workflowStage).toBe('pending_faculty');
    expect(o.facultyApprovalStatus).toBe('pending');
    expect(o.adminApprovalStatus).toBe('pending');
    expect(h.mail.of('sendFacultyStudentOpportunityVerification')).toHaveLength(
      1,
    );
    expect(await facultyPending(fac)).toContain(id);
    // CIEL PK's list shows rows still with the faculty, but final approval is refused.
    expect((await adminApprove(h, admin, id)).status).toBe(400);
  });

  it('a direct edit while waiting for CIEL PK: changed hours go back to the faculty; a title fix stays with CIEL PK', async () => {
    const { student, fac, payload, id } = await submit();
    const token = (await h.reload(id)).faculty_verification_token;
    expect((await verifyToken(h, token)).status).toBe(201);
    expect((await h.reload(id)).workflowStage).toBe('pending_admin');

    const typo = await save(student, id, {
      ...payload,
      title: `${String(payload.title)} (typo)`,
    });
    expect(typo.status).toBe(201);
    expect((typo.body as { message: string }).message).not.toMatch(
      /resubmitted/i,
    );
    let o = await h.reload(id);
    expect(o.workflowStage).toBe('pending_admin');
    expect(o.version).toBe(1);

    h.mail.reset();
    const timeline = payload.timeline as Record<string, unknown>;
    const hours = await save(student, id, {
      ...payload,
      timeline: { ...timeline, expected_hours: 45 },
    });
    expect(hours.status).toBe(201);
    expect((hours.body as { message: string }).message).toMatch(/resubmitted/i);
    o = await h.reload(id);
    expect(o.workflowStage).toBe('pending_faculty');
    expect(o.version).toBe(2);
    expect(h.mail.of('sendFacultyStudentOpportunityVerification')).toHaveLength(
      1,
    );
    expect(await facultyPending(fac)).toContain(id);
    // CIEL PK's list shows rows still with the faculty, but final approval is refused.
    expect((await adminApprove(h, admin, id)).status).toBe(400);
  });

  it('a new site after the partner approved: faculty first, then the partner again on a fresh link', async () => {
    const partnerEmail = `host.${uniq()}@e2e.test`;
    const { student, payload, id } = await submit((f) =>
      partnerPayload(f, partnerEmail),
    );
    let o = await h.reload(id);
    expect((await verifyToken(h, o.faculty_verification_token)).status).toBe(
      201,
    );
    o = await h.reload(id);
    const firstPartnerToken = o.partnerToken;
    expect((await verifyToken(h, firstPartnerToken)).status).toBe(201);
    expect((await h.reload(id)).workflowStage).toBe('pending_admin');

    const s = await save(student, id, {
      ...payload,
      location: {
        ...(payload.location as Record<string, unknown>),
        city: 'Karachi',
      },
    });
    expect(s.status).toBe(201);
    o = await h.reload(id);
    expect(o.workflowStage).toBe('pending_faculty');
    expect(o.partnerApprovalStatus).toBe('pending');
    expect(o.partnerToken).not.toBe(firstPartnerToken);
    expect([400, 404]).toContain(
      (await verifyToken(h, firstPartnerToken)).status,
    );

    h.mail.reset();
    expect((await verifyToken(h, o.faculty_verification_token)).status).toBe(
      201,
    );
    o = await h.reload(id);
    expect(o.workflowStage).toBe('pending_partner');
    const sent = h.mail.of('sendPartnerVerification');
    expect(sent).toHaveLength(1);
    expect(sent[0].args[2]).toBe(o.partnerToken);
    expect((await verifyToken(h, o.partnerToken)).status).toBe(201);
    expect((await adminApprove(h, admin, id)).status).toBe(201);
    expect((await h.reload(id)).workflowStage).toBe('live');
  });
});
