import {
  applyEvidenceAccess,
  canDownloadEvidence,
  canViewEvidence,
  effectiveEvidenceVisibility,
} from './evidence-access.util';

/** Shape of the `data` block after `applyEvidenceAccess`, as these tests read it. */
type AccessedData = {
  section8: { description?: string; evidence_files?: string[] };
  section1: { attendance_logs: Array<{ hours: number }> };
  review_package: { documents: { evidence: { count: number } } };
  evidence_access: {
    can_view: boolean;
    can_download: boolean;
    message: string | null;
  };
};

const restricted = { media_visible: 'restricted' };
const publicOk = { media_visible: 'public', public_share_permission: true };
const publicNoConsent = { media_visible: 'public' };

describe('evidence access matrix', () => {
  it('defaults to restricted and demotes public without permission', () => {
    expect(effectiveEvidenceVisibility(undefined)).toBe('restricted');
    expect(effectiveEvidenceVisibility(publicNoConsent)).toBe('restricted');
    expect(effectiveEvidenceVisibility({ media_visible: 'internal' })).toBe(
      'private',
    );
    expect(effectiveEvidenceVisibility(publicOk)).toBe('public');
  });

  it.each(['restricted', 'private'])('%s: role/approval matrix', (v) => {
    const pending = { section8: { media_visible: v }, admin_status: 'pending' };
    const approved = { ...pending, admin_status: 'approved' };
    // Academic roles open restricted evidence; private is the student and Super Admin only.
    const academic = v === 'restricted';
    expect(canViewEvidence(pending, 'student')).toBe(true);
    expect(canViewEvidence(pending, 'admin')).toBe(true);
    expect(canViewEvidence(approved, 'student')).toBe(true);
    expect(canViewEvidence(approved, 'admin')).toBe(true);
    expect(canViewEvidence(pending, 'faculty')).toBe(academic);
    expect(canViewEvidence(pending, 'university')).toBe(academic);
    expect(canViewEvidence(approved, 'faculty')).toBe(academic);
    expect(canViewEvidence(approved, 'university')).toBe(academic);
    expect(canViewEvidence(approved, 'partner')).toBe(false);
    expect(canViewEvidence(approved, 'public')).toBe(false);
    expect(canDownloadEvidence(approved)).toBe(false);
    for (const role of [
      'student',
      'faculty',
      'university',
      'partner',
      'public',
    ] as const) {
      expect(canDownloadEvidence(approved, role)).toBe(false);
    }
    // Super Admin may download restricted / private originals.
    expect(canDownloadEvidence(pending, 'admin')).toBe(true);
    expect(canDownloadEvidence(approved, 'admin')).toBe(true);
  });

  it('private: faculty and university get the written report without file links', () => {
    const resp = {
      data: {
        admin_status: 'approved',
        section8: {
          media_visible: 'private',
          evidence_files: ['https://x/a.pdf'],
          description: 'd',
        },
        section1: {
          attendance_logs: [{ evidence_url: 'https://x/b.jpg', hours: 2 }],
        },
      },
    };
    for (const role of ['faculty', 'university'] as const) {
      const out = applyEvidenceAccess(resp, role)
        .data as unknown as AccessedData;
      expect(out.section8.evidence_files).toEqual([]);
      expect(out.section8.description).toBe('d');
      expect(out.section1.attendance_logs[0].hours).toBe(2);
      expect(out.evidence_access.can_view).toBe(false);
      expect(out.evidence_access.message).toMatch(
        /only the student and CIEL PK Super Admin/,
      );
    }
    const partner = applyEvidenceAccess(resp, 'partner')
      .data as unknown as AccessedData;
    expect(partner.evidence_access.message).toBe(
      'Evidence verified — not publicly available',
    );
    const student = applyEvidenceAccess(resp, 'student')
      .data as unknown as AccessedData;
    expect(student.section8.evidence_files).toEqual(['https://x/a.pdf']);
  });

  it('public: everyone views and downloads', () => {
    const r = { section8: publicOk, admin_status: 'pending' };
    expect(canViewEvidence(r, 'public')).toBe(true);
    expect(canViewEvidence(r, 'partner')).toBe(true);
    expect(canDownloadEvidence(r)).toBe(true);
  });

  it('strips file URLs for a locked viewer but leaves other data', () => {
    const resp = {
      data: {
        admin_status: 'pending',
        section8: {
          ...restricted,
          evidence_files: ['https://x/a.pdf'],
          description: 'd',
        },
        section1: {
          attendance_logs: [{ evidence_url: 'https://x/b.jpg', hours: 2 }],
          media_urls: ['https://x/c.jpg'],
        },
        evidence_urls: ['https://x/a.pdf'],
        review_package: {
          documents: { evidence: { count: 1, files: [{ url: 'u' }] } },
        },
      },
    };
    const out = applyEvidenceAccess(resp, 'partner')
      .data as unknown as AccessedData;
    expect(JSON.stringify(out)).not.toContain('https://x/');
    expect(out.section8.description).toBe('d');
    expect(out.section1.attendance_logs[0].hours).toBe(2);
    expect(out.review_package.documents.evidence.count).toBe(0);
    expect(out.evidence_access.can_view).toBe(false);
    expect(resp.data.evidence_urls).toHaveLength(1); // input not mutated
  });

  it('keeps URLs for admin and faculty on restricted (view only); partner stays locked', () => {
    const resp = {
      data: {
        admin_status: 'pending',
        section8: { ...restricted, evidence_files: ['https://x/a'] },
      },
    };
    expect(
      (applyEvidenceAccess(resp, 'admin').data as unknown as AccessedData)
        .section8.evidence_files,
    ).toHaveLength(1);
    const f = applyEvidenceAccess(resp, 'faculty')
      .data as unknown as AccessedData;
    expect(f.section8.evidence_files).toHaveLength(1);
    expect(f.evidence_access.can_download).toBe(false);
    const p = applyEvidenceAccess(resp, 'partner')
      .data as unknown as AccessedData;
    expect(p.section8.evidence_files).toEqual([]);
    expect(p.evidence_access.message).toMatch(/not publicly available/);
  });
});
