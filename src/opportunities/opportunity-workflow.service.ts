import { Injectable, NotFoundException } from '@nestjs/common';
import { Opportunity } from './entities/opportunity.entity';
import { buildOpportunityApprovalTracker } from './opportunity-approval-tracker.util';

/** Canonical stages aligned with CIEL frontend (`opportunityWorkflow.ts`). */
export const WORKFLOW_STAGE = {
  PENDING_FACULTY: 'pending_faculty',
  PENDING_PARTNER: 'pending_partner',
  PENDING_ADMIN: 'pending_admin',
  LIVE: 'live',
  REJECTED: 'rejected',
  REVISION: 'revision',
} as const;

export const LINE_STATUS = {
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  /** Reviewer asked the student to update and resubmit (not a terminal reject). */
  REVISION_REQUESTED: 'revision_requested',
  SKIPPED: 'skipped',
  NOT_APPLICABLE: 'not_applicable',
  NOT_REQUIRED: 'not_required',
} as const;

export type ApprovalActor = { id?: string | null; name?: string | null } | null;

/** CIEL PK recording a reviewer's decision for them (the reviewer confirmed off-platform). The
 * history entry keeps the reviewer's `line`, names the admin as the actor, carries the admin's
 * note as `reason`, and is marked `recordedBy: 'admin'`. */
export type RecordedFor = { by: 'admin'; note: string };

/**
 * Centralizes student-created opportunity lifecycle without breaking legacy `status` consumers.
 */
@Injectable()
export class OpportunityWorkflowService {
  /** Append-only audit entry: actor + timestamp + the opportunity's version at the time of the
   * action. Never mutates a past entry — only ever pushes a new one. */
  private stamp(
    opp: Opportunity,
    line: 'faculty' | 'partner' | 'admin',
    action: 'approved' | 'rejected' | 'revision_requested' | 'recalled',
    actor?: ApprovalActor,
    reason?: string | null,
    recordedFor?: RecordedFor,
  ): void {
    if (!Array.isArray(opp.approvalHistory)) opp.approvalHistory = [];
    opp.approvalHistory.push({
      line,
      action,
      actorId: actor?.id ?? null,
      actorName: actor?.name ?? null,
      at: new Date().toISOString(),
      version: opp.version || 1,
      reason: reason ?? null,
      ...(recordedFor ? { recordedBy: 'admin' as const } : {}),
    });
  }

  private responseStatus(opp: Opportunity): string {
    if (opp.workflowStage === WORKFLOW_STAGE.LIVE && opp.admin_approved)
      return 'live';
    if (
      opp.workflowStage === WORKFLOW_STAGE.PENDING_FACULTY ||
      opp.workflowStage === WORKFLOW_STAGE.PENDING_PARTNER ||
      opp.workflowStage === WORKFLOW_STAGE.PENDING_ADMIN ||
      (opp.workflowStage === WORKFLOW_STAGE.LIVE && !opp.admin_approved)
    ) {
      return 'pending_verification';
    }
    if (opp.workflowStage === WORKFLOW_STAGE.REJECTED) return 'rejected';
    if (opp.workflowStage === WORKFLOW_STAGE.REVISION) return 'revision';
    return opp.status;
  }

  initStudentCreated(opp: Opportunity, requiresPartner: boolean): void {
    opp.isStudentCreated = true;
    opp.requiresPartnerApproval = requiresPartner;
    opp.workflowStage = WORKFLOW_STAGE.PENDING_FACULTY;
    opp.status = 'pending_faculty';
    opp.facultyApprovalStatus = LINE_STATUS.PENDING;
    opp.partnerApprovalStatus = requiresPartner
      ? LINE_STATUS.PENDING
      : LINE_STATUS.NOT_APPLICABLE;
    opp.adminApprovalStatus = LINE_STATUS.PENDING;
    // Never inherit a client-supplied live/approved flag from the create DTO.
    opp.admin_approved = false;
    opp.faculty_verified = false;
    opp.faculty_verification_status = 'pending_faculty';
  }

  /**
   * Private / independent undergraduate candidate: no faculty listing reviewer.
   * Optional host acknowledgement, then CIEL PK.
   */
  initStudentPrivateCandidate(
    opp: Opportunity,
    requiresPartner: boolean,
  ): void {
    opp.isStudentCreated = true;
    opp.requiresPartnerApproval = requiresPartner;
    opp.facultyApprovalStatus = LINE_STATUS.NOT_APPLICABLE;
    opp.faculty_verified = true;
    opp.faculty_verification_status = 'not_required';
    opp.adminApprovalStatus = LINE_STATUS.PENDING;
    opp.admin_approved = false;
    if (requiresPartner) {
      opp.partnerApprovalStatus = LINE_STATUS.PENDING;
      opp.workflowStage = WORKFLOW_STAGE.PENDING_PARTNER;
      opp.status = 'pending_partner';
      opp.partnerVerified = false;
    } else {
      opp.partnerApprovalStatus = LINE_STATUS.NOT_APPLICABLE;
      opp.partnerVerified = true;
      opp.workflowStage = WORKFLOW_STAGE.PENDING_ADMIN;
      opp.status = 'pending_approval';
    }
  }

  /**
   * CIEL PK Super Admin posting: the creator is already the platform admin, so there is no
   * second CIEL approval. Partner / faculty acknowledgement is required only when those
   * stakeholders are actually named on the opportunity.
   */
  initCielAdminCreated(
    opp: Opportunity,
    opts: { requiresPartner: boolean; requiresFaculty: boolean },
  ): void {
    opp.isStudentCreated = false;
    opp.requiresPartnerApproval = opts.requiresPartner;
    opp.adminApprovalStatus = LINE_STATUS.APPROVED;
    opp.facultyApprovalStatus = opts.requiresFaculty
      ? LINE_STATUS.PENDING
      : LINE_STATUS.NOT_APPLICABLE;
    if (opts.requiresFaculty) {
      opp.faculty_verified = false;
      opp.faculty_verification_status = 'pending_faculty';
    } else {
      opp.faculty_verified = true;
      opp.faculty_verification_status = 'not_required';
    }
    opp.partnerApprovalStatus = opts.requiresPartner
      ? LINE_STATUS.PENDING
      : LINE_STATUS.NOT_APPLICABLE;
    if (opts.requiresFaculty) {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_FACULTY;
      opp.status = 'pending_faculty';
      opp.admin_approved = false;
      opp.partnerVerified = !opts.requiresPartner;
    } else if (opts.requiresPartner) {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_PARTNER;
      opp.status = 'pending_partner';
      opp.admin_approved = false;
      opp.partnerVerified = false;
    } else {
      this.afterAdminApproved(opp);
    }
  }

  /**
   * Faculty-authored posting: no separate faculty-approval step; optional partner gate then admin.
   */
  initFacultyCreated(opp: Opportunity, requiresPartner: boolean): void {
    opp.isStudentCreated = false;
    opp.requiresPartnerApproval = requiresPartner;
    opp.facultyApprovalStatus = LINE_STATUS.APPROVED;
    // Keep the legacy mirror fields in sync with the line above: this path self-approves at the
    // faculty line and never runs the token-link `afterFacultyVerified()` flow that would
    // otherwise be the only place these get set, so anything still reading the legacy fields
    // (rather than `facultyApprovalStatus`) would otherwise see this row as forever
    // "pending_faculty" even though it has already moved past that stage.
    opp.faculty_verified = true;
    opp.faculty_verification_status = 'faculty_verified';
    opp.partnerApprovalStatus = requiresPartner
      ? LINE_STATUS.PENDING
      : LINE_STATUS.NOT_APPLICABLE;
    opp.adminApprovalStatus = LINE_STATUS.PENDING;
    opp.admin_approved = false;
    if (requiresPartner) {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_PARTNER;
      opp.status = 'pending_partner';
      opp.partnerVerified = false;
    } else {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_ADMIN;
      opp.status = 'pending_approval';
    }
  }

  /**
   * NGO / Partner Organization / Corporate creator: CIEL PK admin review is always required.
   * Optional faculty link and/or partner ack and/or executing-org portal confirm run first.
   */
  initOrgCreated(
    opp: Opportunity,
    opts: {
      requiresPartner: boolean;
      requiresFaculty: boolean;
      needsExecutingOrg: boolean;
    },
  ): void {
    opp.isStudentCreated = false;
    opp.requiresPartnerApproval = opts.requiresPartner;
    opp.admin_approved = false;
    opp.adminApprovalStatus = LINE_STATUS.PENDING;

    if (opts.requiresFaculty) {
      opp.facultyApprovalStatus = LINE_STATUS.PENDING;
      opp.faculty_verified = false;
      if (!opp.faculty_verification_status) {
        opp.faculty_verification_status = 'pending_faculty';
      }
    } else {
      opp.facultyApprovalStatus = LINE_STATUS.NOT_APPLICABLE;
    }

    opp.partnerApprovalStatus = opts.requiresPartner
      ? LINE_STATUS.PENDING
      : LINE_STATUS.NOT_APPLICABLE;
    if (opts.requiresPartner) {
      opp.partnerVerified = false;
    }

    // Executing-org portal confirm runs first when present (parallel partner token may exist).
    if (opts.needsExecutingOrg) {
      opp.workflowStage = null;
      opp.status = 'pending_execution';
      return;
    }
    if (opts.requiresFaculty) {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_FACULTY;
      opp.status = 'pending_faculty';
      return;
    }
    if (opts.requiresPartner) {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_PARTNER;
      opp.status = 'pending_partner';
      return;
    }
    opp.workflowStage = WORKFLOW_STAGE.PENDING_ADMIN;
    opp.status = 'pending_approval';
  }

  /**
   * After faculty verifies via token link.
   */
  afterFacultyVerified(opp: Opportunity, actor?: ApprovalActor): void {
    this.stamp(opp, 'faculty', 'approved', actor);
    if (!opp.isStudentCreated) {
      // Legacy liaison flow, and now also an NGO/Partner Organization creator's optionally-linked
      // faculty gate — either way, complete the faculty line and route to the next required stage.
      opp.faculty_verified = true;
      opp.faculty_verification_status = 'faculty_verified';
      opp.facultyApprovalStatus = LINE_STATUS.APPROVED;
      if (
        opp.status === 'pending_faculty' ||
        opp.status === 'pending_verification'
      ) {
        // Executing-org portal confirm can still be open; do not skip it for admin/partner.
        if (opp.execution_verification_token && !opp.execution_verified) {
          opp.workflowStage = null;
          opp.status = 'pending_execution';
          return;
        }
        if (
          opp.requiresPartnerApproval &&
          opp.partnerApprovalStatus !== LINE_STATUS.APPROVED
        ) {
          opp.workflowStage = WORKFLOW_STAGE.PENDING_PARTNER;
          opp.status = 'pending_partner';
          if (
            !opp.partnerApprovalStatus ||
            opp.partnerApprovalStatus === LINE_STATUS.NOT_APPLICABLE
          ) {
            opp.partnerApprovalStatus = LINE_STATUS.PENDING;
          }
        } else if (
          opp.adminApprovalStatus === LINE_STATUS.APPROVED ||
          opp.adminApprovalStatus === LINE_STATUS.NOT_REQUIRED
        ) {
          this.afterAdminApproved(opp, actor);
        } else {
          opp.workflowStage = WORKFLOW_STAGE.PENDING_ADMIN;
          opp.status = 'pending_approval';
        }
      }
      return;
    }

    opp.faculty_verified = true;
    opp.faculty_verification_status = 'faculty_verified';
    opp.facultyApprovalStatus = LINE_STATUS.APPROVED;

    if (opp.requiresPartnerApproval) {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_PARTNER;
      opp.status = 'pending_partner';
      if (
        !opp.partnerApprovalStatus ||
        opp.partnerApprovalStatus === LINE_STATUS.NOT_APPLICABLE
      ) {
        opp.partnerApprovalStatus = LINE_STATUS.PENDING;
      }
    } else {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_ADMIN;
      opp.status = 'pending_approval';
    }
  }

  /**
   * Partner clicked verify link (student-created flow, `partnerToken`).
   */
  afterPartnerVerified(
    opp: Opportunity,
    actor?: ApprovalActor,
    recordedFor?: RecordedFor,
  ): void {
    if (!opp.isStudentCreated) return;
    this.stamp(
      opp,
      'partner',
      'approved',
      actor,
      recordedFor?.note,
      recordedFor,
    );

    opp.partnerVerified = true;
    opp.partnerApprovalStatus = LINE_STATUS.APPROVED;
    opp.workflowStage = WORKFLOW_STAGE.PENDING_ADMIN;
    opp.status = 'pending_approval';
  }

  afterPartnerRejected(
    opp: Opportunity,
    reason?: string | null,
    actor?: ApprovalActor,
  ): void {
    this.stamp(opp, 'partner', 'rejected', actor, reason);
    opp.partnerVerified = false;
    opp.partnerApprovalStatus = LINE_STATUS.REJECTED;
    opp.workflowStage = WORKFLOW_STAGE.REJECTED;
    opp.status = 'rejected';
    if (reason) {
      opp.rejectionReason = reason;
    }
  }

  /** Faculty-authored opportunity: partner used magic link → CIEL admin queue. */
  afterFacultyCreatedPartnerVerified(
    opp: Opportunity,
    actor?: ApprovalActor,
    recordedFor?: RecordedFor,
  ): void {
    if (opp.isStudentCreated) return;
    this.stamp(
      opp,
      'partner',
      'approved',
      actor,
      recordedFor?.note,
      recordedFor,
    );
    opp.partnerVerified = true;
    opp.partnerApprovalStatus = LINE_STATUS.APPROVED;
    // Executing-org confirmation can run in parallel; do not skip `pending_execution` until that gate clears.
    if (opp.execution_verification_token && !opp.execution_verified) {
      opp.workflowStage = null;
      opp.status = 'pending_execution';
      return;
    }
    // A partner link must never leapfrog a faculty gate that is still open.
    if (
      opp.facultyApprovalStatus === LINE_STATUS.PENDING &&
      !opp.faculty_verified
    ) {
      opp.workflowStage = WORKFLOW_STAGE.PENDING_FACULTY;
      opp.status = 'pending_faculty';
      return;
    }
    if (
      opp.adminApprovalStatus === LINE_STATUS.APPROVED ||
      opp.adminApprovalStatus === LINE_STATUS.NOT_REQUIRED
    ) {
      this.afterAdminApproved(opp, actor);
      return;
    }
    opp.workflowStage = WORKFLOW_STAGE.PENDING_ADMIN;
    opp.status = 'pending_approval';
  }

  /** Faculty rejects a student-created proposal (dashboard or future API). */
  afterFacultyRejected(
    opp: Opportunity,
    reason?: string | null,
    actor?: ApprovalActor,
  ): void {
    this.stamp(opp, 'faculty', 'rejected', actor, reason);
    if (opp.isStudentCreated) {
      opp.faculty_verified = false;
      opp.faculty_verification_status = 'rejected';
      opp.facultyApprovalStatus = LINE_STATUS.REJECTED;
      opp.workflowStage = WORKFLOW_STAGE.REJECTED;
      opp.status = 'rejected';
      if (reason) {
        opp.rejectionReason = reason;
      }
      return;
    }
    opp.faculty_verification_status = 'rejected';
    opp.status = 'rejected';
    opp.workflowStage = WORKFLOW_STAGE.REJECTED;
    opp.facultyApprovalStatus = LINE_STATUS.REJECTED;
    if (reason) {
      opp.rejectionReason = reason;
    }
  }

  afterAdminApproved(
    opp: Opportunity,
    actor?: ApprovalActor,
    instructions?: string | null,
  ): void {
    this.stamp(opp, 'admin', 'approved', actor, instructions);
    opp.admin_approved = true;
    opp.adminApprovalStatus = LINE_STATUS.APPROVED;
    opp.workflowStage = WORKFLOW_STAGE.LIVE;

    if (opp.isStudentCreated) {
      opp.status = 'active';
      return;
    }

    // Faculty / org postings: CIEL admin approval makes the listing live for students.
    // Only mark partner verified when there was no partner gate (or it already cleared) —
    // never invent a partner ack that never happened.
    if (!opp.requiresPartnerApproval) {
      opp.partnerVerified = true;
      if (
        !opp.partnerApprovalStatus ||
        opp.partnerApprovalStatus === LINE_STATUS.NOT_APPLICABLE ||
        opp.partnerApprovalStatus === LINE_STATUS.PENDING
      ) {
        opp.partnerApprovalStatus = LINE_STATUS.NOT_APPLICABLE;
      }
    }
    opp.status = 'active';
  }

  afterAdminRejected(
    opp: Opportunity,
    reason?: string | null,
    actor?: ApprovalActor,
  ): void {
    this.stamp(opp, 'admin', 'rejected', actor, reason);
    opp.adminApprovalStatus = LINE_STATUS.REJECTED;
    opp.workflowStage = WORKFLOW_STAGE.REJECTED;
    opp.status = 'rejected';
    // A rejected listing is not approved: leaving the legacy flag true made the tracker show the
    // admin step as done and sent the student edit path to "approved listings cannot be updated".
    opp.admin_approved = false;
    if (reason) {
      opp.rejectionReason = reason;
    }
  }

  /** Faculty asks the student to update supervision/details and resubmit. */
  afterFacultyRevision(
    opp: Opportunity,
    reason?: string | null,
    actor?: ApprovalActor,
  ): void {
    this.stamp(opp, 'faculty', 'revision_requested', actor, reason);
    if (opp.isStudentCreated) {
      opp.faculty_verified = false;
      opp.faculty_verification_status = WORKFLOW_STAGE.PENDING_FACULTY;
      opp.facultyApprovalStatus = LINE_STATUS.REVISION_REQUESTED;
      opp.workflowStage = WORKFLOW_STAGE.REVISION;
      opp.status = 'revision';
      if (reason) {
        opp.rejectionReason = reason;
      }
      return;
    }
    opp.faculty_verification_status = WORKFLOW_STAGE.PENDING_FACULTY;
    opp.facultyApprovalStatus = LINE_STATUS.REVISION_REQUESTED;
    opp.workflowStage = WORKFLOW_STAGE.REVISION;
    opp.status = 'revision';
    if (reason) {
      opp.rejectionReason = reason;
    }
  }

  /** Partner asks the creator to update partner/execution details and resubmit. */
  afterPartnerRevision(
    opp: Opportunity,
    reason?: string | null,
    actor?: ApprovalActor,
  ): void {
    this.stamp(opp, 'partner', 'revision_requested', actor, reason);
    opp.partnerVerified = false;
    opp.partnerApprovalStatus = LINE_STATUS.REVISION_REQUESTED;
    opp.workflowStage = WORKFLOW_STAGE.REVISION;
    opp.status = 'revision';
    if (reason) {
      opp.rejectionReason = reason;
    }
  }

  /**
   * The student takes the listing back from the reviewer holding it ("Recall & Edit"). `line` is
   * that reviewer; the entry records it so the history reads "recalled from Faculty". Line
   * statuses stay as they are (an approval already given stays given; the held line stays
   * pending), so the resubmission goes back to the same reviewer unless the edit reopens more.
   */
  afterCreatorRecall(
    opp: Opportunity,
    line: 'faculty' | 'partner' | 'admin',
    actor?: ApprovalActor,
    note?: string | null,
  ): void {
    this.stamp(opp, line, 'recalled', actor, note);
    opp.workflowStage = WORKFLOW_STAGE.REVISION;
    opp.status = 'revision';
    // A recall is not reviewer feedback: an earlier reviewer's reason must not reappear as if it
    // were the reason for this round.
    opp.rejectionReason = null;
  }

  /** CIEL admin asks the student to update before final approval (faculty/partner lines may stay approved). */
  afterAdminRevision(
    opp: Opportunity,
    reason?: string | null,
    actor?: ApprovalActor,
  ): void {
    this.stamp(opp, 'admin', 'revision_requested', actor, reason);
    opp.admin_approved = false;
    opp.adminApprovalStatus = LINE_STATUS.REVISION_REQUESTED;
    opp.workflowStage = WORKFLOW_STAGE.REVISION;
    opp.status = 'revision';
    if (reason) {
      opp.rejectionReason = reason;
    }
  }

  /**
   * API card for "My Projects" / student lists (snake_case for frontend).
   */
  toStudentProjectCard(
    opp: Opportunity,
    extra?: { teamMembers?: unknown[] },
  ): Record<string, unknown> {
    const org = opp.organization as { name?: string | null } | null | undefined;
    const sdgInfo = opp.sdg_info as { sdg_id?: string | null } | null;
    const objectives = opp.objectives as { description?: string | null } | null;
    const tracker = buildOpportunityApprovalTracker(opp);
    return {
      id: opp.id,
      title: opp.title,
      creator_id: opp.creatorId,
      creatorId: opp.creatorId,
      organization: org?.name || 'Unknown',
      category: sdgInfo?.sdg_id || opp.sdg || 'General',
      status: this.responseStatus(opp),
      submitted_at: opp.createdAt?.toISOString?.() ?? opp.createdAt,
      description: objectives?.description || '',
      teamMembers: extra?.teamMembers ?? [],
      admin_approved: opp.admin_approved === true,
      workflow_stage: opp.workflowStage,
      faculty_approval_status: opp.facultyApprovalStatus,
      partner_approval_status: opp.partnerApprovalStatus,
      admin_approval_status: opp.adminApprovalStatus,
      is_student_created: opp.isStudentCreated,
      source: opp.isStudentCreated ? 'student_created' : 'participant',
      faculty_verified: opp.faculty_verified,
      faculty_verification_status: opp.faculty_verification_status,
      requires_partner_approval: opp.requiresPartnerApproval,
      liaison_verified: opp.liaisonVerified,
      rejection_reason: opp.rejectionReason ?? null,
      public_code: tracker.public_code,
      linked_draft: tracker.linked_draft,
      currently_with: tracker.currently_with,
      currently_with_role: tracker.currently_with_role,
      next_step: tracker.next_step,
      waiting_since: tracker.waiting_since,
      approval_route: tracker.route,
      approval_checklist: tracker.checklist,
    };
  }

  assertThrowsIfNotFound<T>(opp: T | null): asserts opp is T {
    if (!opp) throw new NotFoundException('Opportunity not found');
  }
}
