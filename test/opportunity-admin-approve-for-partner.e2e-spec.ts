import {
  bootHarness,
  Harness,
  E2eUser,
  studentPayload,
  uniq,
} from './e2e/harness';
import { adminApprove, verifyToken } from './e2e/helpers';
import { UserRole } from '../src/users/enums/user-role.enum';

/**
 * CIEL PK approves the partner step for a partner who confirmed off-platform but never clicked
 * their link (All Projects → "Approve for partner"). Only while the partner could approve it
 * themselves: never before the faculty, never on a rejected / revision / no-partner listing.
 * Real Nest app + real Postgres scratch DB, fictional people.
 */
describe('Admin approves the partner step on behalf of the partner (real app)', () => {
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

  type Hist = {
    line: string;
    action: string;
    actorId?: string | null;
    reason?: string | null;
    recordedBy?: string | null;
  };
  const history = async (id: string) =>
    ((await h.reload(id)).approvalHistory ?? []) as Hist[];

  const NOTE = 'Partner contact confirmed by phone';

  const approveForPartner = (u: E2eUser | null, id: string, note?: string) =>
    h
      .as(u)
      .post(`/admin/opportunities/${id}/approve-for-partner`)
      .send(note === undefined ? {} : { note });

  type ProjRow = { id: string; admin_can_approve_for_partner?: boolean };
  const projectsFlag = async (id: string) => {
    const res = await h.as(admin).get('/admin/projects');
    expect(res.status).toBe(200);
    const b = res.body as ProjRow[] | { data?: ProjRow[] };
    const rows = Array.isArray(b) ? b : (b.data ?? []);
    return rows.find((r) => r.id === id)?.admin_can_approve_for_partner;
  };
  const queueFlag = async (id: string) => {
    const res = await h.as(admin).get('/admin/opportunities/approval-queue');
    expect(res.status).toBe(200);
    const b = res.body as ProjRow[] | { data?: ProjRow[] };
    const rows = Array.isArray(b) ? b : (b.data ?? []);
    return rows.find((r) => r.id === id)?.admin_can_approve_for_partner;
  };

  const submitWithPartner = async () => {
    const student = await h.makeUser(UserRole.STUDENT);
    const fac = await h.makeUser(UserRole.FACULTY);
    const partnerEmail = `host.${uniq()}@e2e.test`;
    const payload = studentPayload(fac.email, {
      title: `Partner proxy ${uniq()}`,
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
    const r = await h.as(student).post('/student/opportunity').send(payload);
    expect(r.status).toBe(201);
    const id = (r.body as { data: { id: string } }).data.id;
    return { student, fac, id };
  };

  it('after the faculty approves, CIEL PK approves the partner step with a note; final approval stays separate', async () => {
    const { student, fac, id } = await submitWithPartner();

    // Still with the faculty: the partner step is not open yet.
    expect(await projectsFlag(id)).toBe(false);
    const early = await approveForPartner(admin, id, NOTE);
    expect(early.status).toBe(400);
    expect(String((early.body as { message?: string }).message)).toMatch(
      /faculty supervisor has not approved/i,
    );
    expect((await h.reload(id)).workflowStage).toBe('pending_faculty');

    const o0 = await h.reload(id);
    expect((await verifyToken(h, o0.faculty_verification_token)).status).toBe(
      201,
    );
    const o1 = await h.reload(id);
    expect(o1.workflowStage).toBe('pending_partner');
    const partnerToken = o1.partnerToken;
    expect(await projectsFlag(id)).toBe(true);
    expect(await queueFlag(id)).toBe(true);

    // Super Admin only; a note is required.
    expect((await approveForPartner(student, id, NOTE)).status).toBe(403);
    expect((await approveForPartner(fac, id, NOTE)).status).toBe(403);
    expect((await approveForPartner(null, id, NOTE)).status).toBe(401);
    expect((await approveForPartner(admin, id)).status).toBe(400);
    expect((await approveForPartner(admin, id, '   ')).status).toBe(400);
    expect((await h.reload(id)).workflowStage).toBe('pending_partner');

    const before = (await history(id)).length;
    h.mail.reset();
    const ok = await approveForPartner(admin, id, NOTE);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({
      success: true,
      already: false,
      data: {
        workflow_stage: 'pending_admin',
        partner_approval_status: 'approved',
        admin_can_approve: true,
      },
    });
    const o2 = await h.reload(id);
    expect(o2.workflowStage).toBe('pending_admin');
    expect(o2.status).toBe('pending_approval');
    expect(o2.partnerVerified).toBe(true);
    expect(o2.facultyApprovalStatus).toBe('approved');
    expect(o2.admin_approved).not.toBe(true);
    const hist = await history(id);
    expect(hist).toHaveLength(before + 1);
    expect(hist[hist.length - 1]).toMatchObject({
      line: 'partner',
      action: 'approved',
      actorId: admin.id,
      reason: NOTE,
      recordedBy: 'admin',
    });
    // The partner is not emailed a new link.
    expect(h.mail.of('sendPartnerVerification')).toHaveLength(0);
    expect(await projectsFlag(id)).toBe(false);

    // Double-click is harmless and stamps nothing.
    const again = await approveForPartner(admin, id, NOTE);
    expect(again.status).toBe(201);
    expect((again.body as { already?: boolean }).already).toBe(true);
    expect(await history(id)).toHaveLength(before + 1);

    // The partner clicking their old link later changes nothing; they can no longer reject it.
    const late = await verifyToken(h, partnerToken);
    expect(late.status).toBe(201);
    expect(String((late.body as { message?: string }).message)).toMatch(
      /already completed/i,
    );
    const lateReject = await h
      .as(null)
      .post('/verifications/partner-decision')
      .send({ token: partnerToken, action: 'reject', reason: 'Late reject' });
    expect(lateReject.status).toBeGreaterThanOrEqual(400);
    const o3 = await h.reload(id);
    expect(o3.workflowStage).toBe('pending_admin');
    expect(await history(id)).toHaveLength(before + 1);

    // CIEL final approval is the normal, separate step.
    expect((await adminApprove(h, admin, id)).status).toBe(201);
    expect((await h.reload(id)).workflowStage).toBe('live');
  });

  it('refused on a listing with no partner, one sent back for revision, or an unknown id', async () => {
    // No partner on the listing: after the faculty it goes straight to CIEL PK.
    const student = await h.makeUser(UserRole.STUDENT);
    const fac = await h.makeUser(UserRole.FACULTY);
    const r = await h
      .as(student)
      .post('/student/opportunity')
      .send(studentPayload(fac.email, { title: `No partner ${uniq()}` }));
    expect(r.status).toBe(201);
    const solo = (r.body as { data: { id: string } }).data.id;
    const s0 = await h.reload(solo);
    expect((await verifyToken(h, s0.faculty_verification_token)).status).toBe(
      201,
    );
    expect((await h.reload(solo)).workflowStage).toBe('pending_admin');
    const noPartner = await approveForPartner(admin, solo, NOTE);
    expect(noPartner.status).toBe(400);
    expect(String((noPartner.body as { message?: string }).message)).toMatch(
      /not waiting on a partner/i,
    );

    // With the partner, then CIEL PK asks for a revision: closed to every reviewer.
    const { id } = await submitWithPartner();
    const o0 = await h.reload(id);
    expect((await verifyToken(h, o0.faculty_verification_token)).status).toBe(
      201,
    );
    expect((await h.reload(id)).workflowStage).toBe('pending_partner');
    const rev = await h
      .as(admin)
      .post(`/admin/opportunities/${id}/revise`)
      .send({ reason: 'Add the venue address' });
    expect(rev.status).toBe(201);
    expect((await h.reload(id)).workflowStage).toBe('revision');
    expect(await projectsFlag(id)).toBe(false);
    expect((await approveForPartner(admin, id, NOTE)).status).toBe(400);
    expect((await h.reload(id)).workflowStage).toBe('revision');

    const missing = await approveForPartner(
      admin,
      '00000000-0000-4000-8000-000000000000',
      NOTE,
    );
    expect(missing.status).toBe(404);
  });
});
