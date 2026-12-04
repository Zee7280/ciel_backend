import { LINE_STATUS, WORKFLOW_STAGE } from './opportunity-workflow.service';

/**
 * Who may act on an opportunity's partner line, as pure predicates so the partner's own dashboard,
 * their magic link and CIEL PK's "approve on the partner's behalf" all read one rule.
 */

export type PartnerLineOpp = {
  status?: string | null;
  workflowStage?: string | null;
  requiresPartnerApproval?: boolean | null;
  partnerVerified?: boolean | null;
  partnerApprovalStatus?: string | null;
  isStudentCreated?: boolean | null;
  faculty_verified?: boolean | null;
};

const CLOSED_STATUSES = [
  'rejected',
  'revision',
  'draft',
  'closed',
  'cancelled',
  'canceled',
  'completed',
  'archived',
];

/** Rejected, sent back for revision, or otherwise out of every reviewer's queue. */
export function isClosedForReviewAction(opp: PartnerLineOpp): boolean {
  const status = String(opp.status || '').toLowerCase();
  return (
    opp.workflowStage === WORKFLOW_STAGE.REJECTED ||
    opp.workflowStage === WORKFLOW_STAGE.REVISION ||
    CLOSED_STATUSES.includes(status)
  );
}

/**
 * True while the partner line is still open: partner approve/reject and Faculty Hub `partner_ack`
 * (covers `pending_execution` + null workflow where the execution org is still pending but the
 * partner may act).
 */
export function isPartnerLineAwaitingReview(opp: PartnerLineOpp): boolean {
  if (String(opp.status || '').toLowerCase() === 'draft') return false;
  // A rejected / revision / closed listing is not in any reviewer's queue, even when this
  // reviewer's own line still reads "pending" (e.g. CIEL PK rejected it first). Acting on it
  // would resurrect a rejected row or skip the creator's required resubmit.
  if (isClosedForReviewAction(opp)) return false;
  if (!opp.requiresPartnerApproval || opp.partnerVerified) return false;
  const pas = opp.partnerApprovalStatus;
  if (
    pas === LINE_STATUS.APPROVED ||
    pas === LINE_STATUS.REJECTED ||
    pas === LINE_STATUS.SKIPPED
  ) {
    return false;
  }
  if (opp.workflowStage === WORKFLOW_STAGE.PENDING_PARTNER) return true;
  if (opp.status === 'pending_partner' || opp.status === 'pending_execution') {
    return true;
  }
  return pas === LINE_STATUS.PENDING || pas == null || pas === '';
}

/**
 * CIEL PK may record the partner's approval for them (the partner confirmed by phone, email or in
 * person but never clicked) exactly when the partner could approve it themselves right now. A
 * student-created opportunity only reaches its partner after the faculty supervisor approved it,
 * so this never skips the faculty step.
 */
export function canAdminApproveForPartner(opp: PartnerLineOpp): boolean {
  if (!isPartnerLineAwaitingReview(opp)) return false;
  if (opp.isStudentCreated && !opp.faculty_verified) return false;
  return true;
}
