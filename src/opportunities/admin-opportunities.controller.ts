import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Query,
  Request,
  UseGuards,
  UseInterceptors,
  Patch,
  Delete,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common';
import { OpportunitiesService } from './opportunities.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { UserRole } from '../users/enums/user-role.enum';
import { UsersService } from '../users/users.service';
import { OpportunityApplicationsService } from './opportunity-applications.service';
import { AdminTeamSafetyService } from './admin-team-safety.service';

import { AdminMutationAuditInterceptor } from '../audit-logs/admin-mutation-audit.interceptor';
import { FacultyDepartmentAlignInterceptor } from './redact-opportunity-secrets.interceptor';
import { AdminPatchTeamMemberDto } from './dto/admin-patch-team-member.dto';
import { AdminMergeTeamMembersDto } from './dto/admin-merge-team-members.dto';
import { AdminTeamOpDto } from './dto/admin-team-op.dto';
import { SetAttendanceRoutingDto } from './dto/set-attendance-routing.dto';
import { AdminSetOpportunityContactsDto } from './dto/admin-set-opportunity-contacts.dto';
import { AdminDirectoryControlDto } from './dto/admin-directory-control.dto';
import { AdminUpdateOpportunityDetailsDto } from './dto/admin-update-opportunity-details.dto';
import { AdminApproveOpportunityDto } from './dto/admin-approve-opportunity.dto';
import { AdminApproveForPartnerDto } from './dto/admin-approve-for-partner.dto';

type AuthedRequest = { user: { id: string; name?: string; email?: string } };

@Controller('admin/opportunities')
@UseGuards(JwtAuthGuard)
@UseInterceptors(
  AdminMutationAuditInterceptor,
  FacultyDepartmentAlignInterceptor,
)
export class AdminOpportunitiesController {
  constructor(
    private readonly opportunitiesService: OpportunitiesService,
    private readonly usersService: UsersService,
    private readonly opportunityApplicationsService: OpportunityApplicationsService,
    private readonly adminTeamSafety: AdminTeamSafetyService,
  ) {}

  private async enrichAdminQueueRows(
    opps: Awaited<ReturnType<OpportunitiesService['findAdminApprovalQueue']>>,
  ) {
    return Promise.all(
      opps.map(async (opp) => {
        let primaryContactId: string | null = null;
        if (opp.organizationId) {
          const primaryUser =
            await this.usersService.findOrganizationPrimaryUser(
              opp.organizationId,
            );
          primaryContactId = primaryUser?.id || null;
        }

        return {
          ...opp,
          partner_name: opp.organization?.name,
          submitted_at: opp.createdAt,
          primary_contact_id: primaryContactId,
        };
      }),
    );
  }

  @Get('pending')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async findAllPending() {
    const opps = await this.opportunitiesService.findAllPending();
    const data = await this.enrichAdminQueueRows(opps);
    return {
      success: true,
      data,
    };
  }

  @Get('approval-queue')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async findApprovalQueue(
    @Query('queue') queue?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = Math.min(
      Math.max(parseInt(limit || '500', 10) || 500, 1),
      500,
    );
    const opps = await this.opportunitiesService.findAdminApprovalQueue(
      queue,
      parsedLimit,
    );
    const data = await this.enrichAdminQueueRows(opps);
    return {
      success: true,
      data,
      queue: queue?.trim().toLowerCase() || 'pending',
    };
  }

  @Post(':id/approve')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async approve(
    @Request() req: AuthedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body?: AdminApproveOpportunityDto,
  ) {
    await this.opportunitiesService.approve(
      id,
      { id: req.user.id, name: req.user.name },
      body?.instructions,
    );
    return { success: true, data: {} };
  }

  /** Partner confirmed off-platform but never clicked: CIEL PK approves the partner step for them.
   * The opportunity then waits for CIEL final approval as usual. */
  @Post(':id/approve-for-partner')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async approveForPartner(
    @Request() req: AuthedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body?: AdminApproveForPartnerDto,
  ) {
    const { already, opportunity } =
      await this.opportunitiesService.adminApproveForPartner(
        id,
        { id: req.user.id, name: req.user.name },
        body?.note,
      );
    return {
      success: true,
      already,
      message: already
        ? 'The partner step was already approved.'
        : 'Partner step approved on behalf of the partner.',
      data: {
        id: opportunity.id,
        workflow_stage: opportunity.workflowStage,
        status: opportunity.status,
        partner_approval_status: opportunity.partnerApprovalStatus,
        admin_can_approve:
          this.opportunitiesService.adminCanFinalApprove(opportunity),
      },
    };
  }

  @Patch(':id/approve')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async approvePatch(
    @Request() req: AuthedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body?: AdminApproveOpportunityDto,
  ) {
    await this.opportunitiesService.approve(
      id,
      { id: req.user.id, name: req.user.name },
      body?.instructions,
    );
    return { success: true, data: {} };
  }

  @Put(':id/status')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async setStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: { status: string },
  ) {
    const saved = await this.opportunitiesService.setStatus(id, body.status);
    return { success: true, data: { id: saved.id, status: saved.status } };
  }

  @Patch(':id/directory-control')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async setDirectoryControl(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: AdminDirectoryControlDto,
  ) {
    return this.opportunitiesService.setDirectoryControl(id, body);
  }

  @Post(':id/reject')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async reject(
    @Request() req: AuthedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: { reason: string },
  ) {
    await this.opportunitiesService.reject(id, body.reason, {
      id: req.user.id,
      name: req.user.name,
    });
    return { success: true, data: {} };
  }

  @Post(':id/revise')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async revise(
    @Request() req: AuthedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: { reason: string },
  ) {
    const saved = await this.opportunitiesService.revise(id, body.reason, {
      id: req.user.id,
      name: req.user.name,
    });
    return {
      success: true,
      data: {
        id: saved.id,
        workflow_stage: saved.workflowStage,
        admin_approval_status: saved.adminApprovalStatus,
      },
    };
  }

  @Get(':opportunityId/incomplete-report-applicants')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  incompleteReportApplicants(@Param('opportunityId') opportunityId: string) {
    return this.opportunityApplicationsService.adminListIncompleteReportApplicants(
      opportunityId,
    );
  }

  @Delete(':opportunityId/applications/:applicationId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteApplicationForIncompleteReport(
    @Param('opportunityId') opportunityId: string,
    @Param('applicationId') applicationId: string,
  ) {
    await this.opportunityApplicationsService.adminDeleteApprovedApplicationForIncompleteReport(
      opportunityId,
      applicationId,
    );
  }

  @Patch(':id/contacts')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async updateContacts(
    @Param('id') id: string,
    @Body() dto: AdminSetOpportunityContactsDto,
  ) {
    return this.opportunitiesService.adminUpdateOpportunityContacts(id, dto);
  }

  /** Fix wrong listing values (title, place, dates, hours, seats, departments) and bind the
   * faculty / organisation accounts. Audited through AdminMutationAuditInterceptor. */
  @Patch(':id/details')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async updateDetails(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AdminUpdateOpportunityDetailsDto,
  ) {
    return this.opportunitiesService.adminUpdateOpportunityDetails(id, dto);
  }

  @Patch(':id/attendance-routing')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async setAttendanceRouting(
    @Param('id') id: string,
    @Body() dto: SetAttendanceRoutingDto,
  ) {
    return this.opportunitiesService.setAttendanceRoutingOverride(
      id,
      dto.override,
    );
  }

  @Get(':id/teams')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async listTeams(@Param('id') opportunityId: string) {
    return this.opportunityApplicationsService.adminListOpportunityTeams(
      opportunityId,
    );
  }

  @Post(':id/teams/merge')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async mergeTeams(
    @Request() req: AuthedRequest,
    @Param('id') opportunityId: string,
    @Body() dto: AdminMergeTeamMembersDto,
  ) {
    return this.opportunityApplicationsService.adminMergeOpportunityTeamMembers(
      opportunityId,
      dto,
      { id: req.user?.id, email: req.user?.email },
    );
  }

  @Post(':id/teams/merge-preview')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async previewMergeTeams(
    @Param('id') opportunityId: string,
    @Body() dto: AdminMergeTeamMembersDto,
  ) {
    return this.adminTeamSafety.adminPreviewMergeTeamMembers(
      opportunityId,
      dto,
    );
  }

  @Post(':id/team-ops/preview')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async previewTeamOp(
    @Param('id') opportunityId: string,
    @Body() dto: AdminTeamOpDto,
  ) {
    return this.adminTeamSafety.adminTeamOp(
      opportunityId,
      dto,
      undefined,
      true,
    );
  }

  @Post(':id/team-ops/apply')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async applyTeamOp(
    @Request() req: AuthedRequest,
    @Param('id') opportunityId: string,
    @Body() dto: AdminTeamOpDto,
  ) {
    return this.adminTeamSafety.adminTeamOp(
      opportunityId,
      dto,
      { id: req.user?.id, email: req.user?.email },
      false,
    );
  }

  @Get(':id/team-snapshots')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async listTeamSnapshots(@Param('id') opportunityId: string) {
    return this.adminTeamSafety.adminListTeamSnapshots(opportunityId);
  }

  @Post(':id/team-snapshots/:snapshotId/restore')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async restoreTeamSnapshot(
    @Request() req: AuthedRequest,
    @Param('id') opportunityId: string,
    @Param('snapshotId', new ParseUUIDPipe()) snapshotId: string,
  ) {
    return this.adminTeamSafety.adminRestoreTeamSnapshot(
      opportunityId,
      snapshotId,
      { id: req.user?.id, email: req.user?.email },
    );
  }

  @Get(':id/teams/:teamId/delete-preview')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async previewDeleteTeam(
    @Param('id') opportunityId: string,
    @Param('teamId') teamId: string,
  ) {
    return this.adminTeamSafety.adminPreviewDeleteTeam(opportunityId, teamId);
  }

  @Get(':id/teams/:teamId/members/:memberId/delete-preview')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async previewDeleteTeamMember(
    @Param('id') opportunityId: string,
    @Param('teamId') teamId: string,
    @Param('memberId') memberId: string,
  ) {
    return this.adminTeamSafety.adminPreviewDeleteTeamMember(
      opportunityId,
      teamId,
      memberId,
    );
  }

  @Delete(':id/teams/:teamId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async deleteTeam(
    @Request() req: AuthedRequest,
    @Param('id') opportunityId: string,
    @Param('teamId') teamId: string,
  ) {
    const { snapshot_id } =
      await this.opportunityApplicationsService.adminDeleteOpportunityTeam(
        opportunityId,
        teamId,
        { id: req.user?.id, email: req.user?.email },
      );
    return { success: true, snapshot_id };
  }

  @Patch(':id/teams/:teamId/members/:memberId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async patchTeamMember(
    @Param('id') opportunityId: string,
    @Param('teamId') teamId: string,
    @Param('memberId') memberId: string,
    @Body() dto: AdminPatchTeamMemberDto,
  ) {
    return this.opportunityApplicationsService.adminPatchOpportunityTeamMember(
      opportunityId,
      teamId,
      memberId,
      dto,
    );
  }

  @Delete(':id/teams/:teamId/members/:memberId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async deleteTeamMember(
    @Request() req: AuthedRequest,
    @Param('id') opportunityId: string,
    @Param('teamId') teamId: string,
    @Param('memberId') memberId: string,
  ) {
    const { snapshot_id } =
      await this.opportunityApplicationsService.adminDeleteOpportunityTeamMember(
        opportunityId,
        teamId,
        memberId,
        { id: req.user?.id, email: req.user?.email },
      );
    return { success: true, snapshot_id };
  }
}
