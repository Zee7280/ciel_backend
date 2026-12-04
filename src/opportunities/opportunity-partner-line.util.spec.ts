import {
  canAdminApproveForPartner,
  isClosedForReviewAction,
  isPartnerLineAwaitingReview,
} from './opportunity-partner-line.util';

/** A student-created opportunity sitting with its partner (fictional). */
const withPartner = () => ({
  isStudentCreated: true,
  faculty_verified: true,
  requiresPartnerApproval: true,
  partnerVerified: false,
  partnerApprovalStatus: 'pending',
  workflowStage: 'pending_partner',
  status: 'pending_partner',
});

describe('partner line predicates', () => {
  it('a student opportunity with its partner may be approved for the partner', () => {
    expect(isPartnerLineAwaitingReview(withPartner())).toBe(true);
    expect(canAdminApproveForPartner(withPartner())).toBe(true);
  });

  it('never before the faculty has approved a student opportunity', () => {
    const o = {
      ...withPartner(),
      faculty_verified: false,
      workflowStage: 'pending_faculty',
      status: 'pending_faculty',
    };
    expect(canAdminApproveForPartner(o)).toBe(false);
  });

  it.each([
    ['no partner on the listing', { requiresPartnerApproval: false }],
    ['partner already approved', { partnerVerified: true }],
    ['partner line approved', { partnerApprovalStatus: 'approved' }],
    ['partner rejected', { partnerApprovalStatus: 'rejected' }],
    ['partner skipped', { partnerApprovalStatus: 'skipped' }],
    [
      'sent back for revision',
      { workflowStage: 'revision', status: 'revision' },
    ],
    ['rejected', { workflowStage: 'rejected', status: 'rejected' }],
    ['draft', { status: 'draft' }],
    ['closed', { status: 'closed' }],
  ])('refused when %s', (_label, over) => {
    expect(canAdminApproveForPartner({ ...withPartner(), ...over })).toBe(
      false,
    );
  });

  it('a faculty / NGO opportunity follows the partner dashboard rule (parallel partner gate)', () => {
    const o = {
      isStudentCreated: false,
      requiresPartnerApproval: true,
      partnerVerified: false,
      partnerApprovalStatus: 'pending',
      workflowStage: null,
      status: 'pending_partner',
    };
    expect(canAdminApproveForPartner(o)).toBe(true);
    expect(
      canAdminApproveForPartner({ ...o, status: 'pending_execution' }),
    ).toBe(true);
  });

  it('closed-for-review covers every out-of-queue status, case-insensitively', () => {
    expect(isClosedForReviewAction({ status: 'Closed' })).toBe(true);
    expect(isClosedForReviewAction({ workflowStage: 'revision' })).toBe(true);
    expect(isClosedForReviewAction({ status: 'pending_partner' })).toBe(false);
    expect(isClosedForReviewAction({})).toBe(false);
  });
});
