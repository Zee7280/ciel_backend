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
 * Student-created opportunity: a reviewer asks for a revision, the student edits it in the wizard
 * (POST /student/opportunity/:id, the same call the frontend makes) and it must be back in the
 * right reviewer's queue: faculty Pending (not Revision, not History) after a faculty revision,
 * and CIEL PK's pending queue after a CIEL PK revision. Real Nest app + real Postgres scratch DB.
 */
describe('Student opportunity: revision -> resubmit -> visible to the reviewer again (real app)', () => {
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
  const ids = (res: { status: number; body: unknown }): string[] => {
    expect(res.status).toBe(200);
    const b = res.body as Body;
    const rows = Array.isArray(b) ? b : (b.data ?? b.items ?? []);
    return rows.map((r) => String(r.id ?? r.opportunity_id));
  };
  const facultyList = async (fac: E2eUser, status = '') =>
    ids(
      await h
        .as(fac)
        .get(
          `/faculty/approvals?${status ? `status=${status}&` : ''}faculty_email=${encodeURIComponent(fac.email)}`,
        ),
    );

  const submit = async () => {
    const student = await h.makeUser(UserRole.STUDENT);
    const fac = await h.makeUser(UserRole.FACULTY);
    const payload = studentPayload(fac.email, {
      title: `Revision check ${uniq()}`,
    });
    const r = await h.as(student).post('/student/opportunity').send(payload);
    expect(r.status).toBe(201);
    const id = (r.body as { data: { id: string } }).data.id;
    return { student, fac, payload, id };
  };

  /** The wizard re-sends the whole form on "Finalize & Resubmit". */
  const resubmit = async (
    student: E2eUser,
    id: string,
    payload: Record<string, unknown>,
  ) => {
    const r = await h
      .as(student)
      .post(`/student/opportunity/${id}`)
      .send({ ...payload, title: `${String(payload.title)} (revised)` });
    expect(r.status).toBe(201);
    expect((r.body as { message?: string }).message).toMatch(/resubmitted/i);
  };

  it('faculty dashboard revision -> student resubmits -> back in faculty Pending; approve -> CIEL PK -> live', async () => {
    const { student, fac, payload, id } = await submit();
    expect(await facultyList(fac)).toContain(id);

    const rev = await h
      .as(fac)
      .post(`/faculty/approvals/${id}/revise`)
      .send({ reason: 'Please add the venue and the safety plan.' });
    expect(rev.status).toBeLessThan(300);
    expect(await facultyList(fac)).not.toContain(id);
    expect(await facultyList(fac, 'revision')).toContain(id);
    expect(await adminQueueIds(h, admin, 'revision')).toContain(id);

    await resubmit(student, id, payload);
    const o = await h.reload(id);
    expect(o.workflowStage).toBe('pending_faculty');
    expect(o.facultyApprovalStatus).toBe('pending');
    expect(await facultyList(fac)).toContain(id);
    expect(await facultyList(fac, 'revision')).not.toContain(id);
    expect(await facultyList(fac, 'history')).not.toContain(id);
    expect(await adminQueueIds(h, admin, 'revision')).not.toContain(id);
    // The faculty is emailed again for the new version.
    expect(h.mail.calls.length).toBeGreaterThan(0);

    const ok = await h
      .as(fac)
      .post(`/faculty/approvals/${id}/approve`)
      .send({});
    expect(ok.status).toBeLessThan(300);
    expect(await adminQueueIds(h, admin)).toContain(id);
    expect((await adminApprove(h, admin, id)).status).toBe(201);
    expect((await h.reload(id)).workflowStage).toBe('live');
  });

  it('faculty email-link revision -> student resubmits -> back in faculty Pending', async () => {
    const { student, fac, payload, id } = await submit();
    const token = (await h.reload(id)).faculty_verification_token;
    const r = await h.as(null).post('/verifications/faculty-decision').send({
      token,
      action: 'revision',
      reason: 'Need dates',
    });
    expect(r.status).toBe(201);
    expect(await facultyList(fac, 'revision')).toContain(id);

    await resubmit(student, id, payload);
    expect((await h.reload(id)).workflowStage).toBe('pending_faculty');
    expect(await facultyList(fac)).toContain(id);
    expect(await facultyList(fac, 'revision')).not.toContain(id);
  });

  it('CIEL PK revision after faculty approval -> student resubmits -> CIEL PK pending (faculty not asked again)', async () => {
    const { student, fac, payload, id } = await submit();
    const token = (await h.reload(id)).faculty_verification_token;
    expect((await verifyToken(h, token)).status).toBe(201);
    expect(await adminQueueIds(h, admin)).toContain(id);
    const rev = await h
      .as(admin)
      .post(`/admin/opportunities/${id}/revise`)
      .send({ reason: 'Add the partner contact.' });
    expect(rev.status).toBe(201);
    expect(await adminQueueIds(h, admin, 'revision')).toContain(id);

    await resubmit(student, id, payload);
    expect((await h.reload(id)).workflowStage).toBe('pending_admin');
    expect(await adminQueueIds(h, admin)).toContain(id);
    expect(await adminQueueIds(h, admin, 'revision')).not.toContain(id);
    expect(await facultyList(fac)).not.toContain(id);
  });

  it('a returned row whose workflowStage was left empty (older data) still resubmits to faculty Pending', async () => {
    const { student, fac, payload, id } = await submit();
    const rev = await h
      .as(fac)
      .post(`/faculty/approvals/${id}/revise`)
      .send({ reason: 'Please add the dates.' });
    expect(rev.status).toBeLessThan(300);
    // Status and the faculty line still say "revision"; only the stage column is missing.
    await h.opps.update(id, { workflowStage: null } as never);

    await resubmit(student, id, payload);
    const o = await h.reload(id);
    expect(o.workflowStage).toBe('pending_faculty');
    expect(o.facultyApprovalStatus).toBe('pending');
    expect(o.version).toBe(2);
    expect(await facultyList(fac)).toContain(id);
  });

  it('an ordinary edit while waiting for faculty is not a resubmission (no new version)', async () => {
    const { student, fac, payload, id } = await submit();
    const r = await h
      .as(student)
      .post(`/student/opportunity/${id}`)
      .send({ ...payload, title: `${String(payload.title)} (typo fixed)` });
    expect(r.status).toBe(201);
    expect((r.body as { message?: string }).message).not.toMatch(
      /resubmitted/i,
    );
    const o = await h.reload(id);
    expect(o.version).toBe(1);
    expect(o.workflowStage).toBe('pending_faculty');
    expect(await facultyList(fac)).toContain(id);
  });
});
