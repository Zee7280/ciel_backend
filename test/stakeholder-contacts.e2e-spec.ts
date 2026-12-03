import { bootHarness, Harness, E2eUser, studentPayload } from './e2e/harness';
import { verifyToken } from './e2e/helpers';
import { UserRole } from '../src/users/enums/user-role.enum';

/**
 * A student opportunity's stakeholders (student, faculty supervisor, partner) see each other's
 * WhatsApp numbers on their own approval lists, so they can contact each other. Someone who is
 * not a stakeholder still gets none. Real Nest app + real Postgres scratch DB (fictional people).
 */
describe('Stakeholder contacts: student, faculty and partner numbers reach each other (real app)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness();
  });
  afterAll(async () => {
    await h.app.close();
  });

  type Row = Record<string, unknown> & { id?: string };
  const rows = (res: { status: number; body: unknown }): Row[] => {
    expect(res.status).toBe(200);
    const b = res.body as Row[] | { data?: Row[] };
    return Array.isArray(b) ? b : (b.data ?? []);
  };
  const rowFor = (list: Row[], id: string): Row => {
    const r = list.find((x) => String(x.id) === id);
    if (!r) throw new Error(`row ${id} not in list`);
    return r;
  };

  const world = async () => {
    const student = await h.makeUser(UserRole.STUDENT, {
      overrides: { phone: '3001112233', countryCode: '+92' },
    });
    const fac = await h.makeUser(UserRole.FACULTY, {
      overrides: { phone: '3004445566', countryCode: '+92' },
    });
    const partner = await h.makeUser(UserRole.NGO, {
      org: await h.makeOrg(),
      overrides: { phone: '3007778899', countryCode: '+92' },
    });
    const res = await h
      .as(student)
      .post('/student/opportunity')
      .send(
        studentPayload(fac.email, {
          executing_context: {
            type: 'partner',
            partner: {
              official_email: partner.email,
              organization_name: 'Helping Hands Trust',
            },
          },
        }),
      );
    expect(res.status).toBe(201);
    const id = (res.body as { data: { id: string } }).data.id;
    return { student, fac, partner, id };
  };

  const facultyRows = (fac: E2eUser) =>
    h
      .as(fac)
      .get(`/faculty/approvals?faculty_email=${encodeURIComponent(fac.email)}`);

  it('faculty sees the student and partner numbers; the student sees faculty and partner', async () => {
    const { student, fac, id } = await world();

    const f = rowFor(rows(await facultyRows(fac)), id);
    expect(f.student_contact_phone).toBe('+923001112233');
    expect(f.partner_contact_phone).toBe('+923007778899');

    const s = rowFor(
      rows(await h.as(student).get('/student/opportunity/mine')),
      id,
    );
    expect(s.faculty_contact_phone).toBe('+923004445566');
    expect(s.partner_contact_phone).toBe('+923007778899');
  });

  it('the partner sees the student and faculty numbers; an unrelated partner does not get the row', async () => {
    const { partner, id } = await world();
    const opp = await h.reload(id);
    expect((await verifyToken(h, opp.faculty_verification_token)).status).toBe(
      201,
    );

    const p = rowFor(
      rows(await h.as(partner).get('/opportunities?partner_id=me')),
      id,
    );
    expect(p.student_contact_phone).toBe('+923001112233');
    expect(p.faculty_contact_phone).toBe('+923004445566');

    const stranger = await h.makeUser(UserRole.NGO, { org: await h.makeOrg() });
    const other = rows(
      await h.as(stranger).get('/opportunities?partner_id=me'),
    );
    expect(other.find((x) => String(x.id) === id)).toBeUndefined();
  });

  it('the public directory never carries a stakeholder number', async () => {
    const { id } = await world();
    const viewer = await h.makeUser(UserRole.STUDENT);
    const list = rows(await h.as(viewer).get('/opportunities'));
    const r = list.find((x) => String(x.id) === id);
    if (r) {
      expect(r.student_contact_phone).toBeUndefined();
      expect(r.faculty_contact_phone).toBeUndefined();
    }
    expect(JSON.stringify(list)).not.toContain('3001112233');
  });
});
