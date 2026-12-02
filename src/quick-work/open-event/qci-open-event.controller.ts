import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../auth/roles.decorator';
import { UserRole } from '../../users/enums/user-role.enum';
import { SubscriptionActiveGuard } from '../../student-subscription/subscription-active.guard';
import { QciOpenEventService } from './qci-open-event.service';
import {
  CheckQciOpenEventDto,
  EndorseQciOpenEventDto,
  MarshalQciOpenEventDto,
  QciDecisionsDto,
  QciFacultyRejectDto,
  QciHostConfirmDto,
  QciPresignDto,
  QciProofDto,
  QciReviewDto,
  RegisterQciOpenEventDto,
  SaveQciOpenEventDto,
  SaveQciRecordDto,
} from './qci-open-event.dto';

type AuthedRequest = { user: { id: string } };

/** Student side: the lead's event and the join / register flow. Same guards as Quick Impact Log. */
@Controller('quick-work/open-events')
@UseGuards(JwtAuthGuard, RolesGuard, SubscriptionActiveGuard)
@Roles(UserRole.STUDENT)
export class QciOpenEventController {
  constructor(private readonly events: QciOpenEventService) {}

  @Get('mine')
  async mine(@Request() req: AuthedRequest) {
    return { success: true, data: await this.events.listMine(req.user) };
  }

  @Get('join/:code')
  async join(@Request() req: AuthedRequest, @Param('code') code: string) {
    return {
      success: true,
      data: await this.events.joinPreview(req.user, code),
    };
  }

  @Post('join/:code/register')
  async register(
    @Request() req: AuthedRequest,
    @Param('code') code: string,
    @Body() dto: RegisterQciOpenEventDto,
  ) {
    return {
      success: true,
      data: await this.events.register(req.user, code, dto),
    };
  }

  @Post()
  async create(
    @Request() req: AuthedRequest,
    @Body() dto: SaveQciOpenEventDto,
  ) {
    return {
      success: true,
      data: await this.events.createDraft(req.user, dto),
    };
  }

  @Get(':id')
  async get(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.getForStudent(req.user, id),
    };
  }

  /** The lead's editable fields (draft form). */
  @Get(':id/draft')
  async draft(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.getDraftFields(req.user, id),
    };
  }

  @Patch(':id')
  async save(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveQciOpenEventDto,
  ) {
    return {
      success: true,
      data: await this.events.saveDraft(req.user, id, dto),
    };
  }

  @Delete(':id')
  async remove(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { success: true, data: await this.events.deleteDraft(req.user, id) };
  }

  @Post(':id/send')
  async send(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.sendToFaculty(req.user, id),
    };
  }

  @Post(':id/withdraw')
  async withdraw(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { success: true, data: await this.events.withdraw(req.user, id) };
  }

  @Post(':id/registration/cancel')
  async cancel(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.cancelRegistration(req.user, id),
    };
  }

  /* ---- phase 2: live check-in ---- */

  @Post(':id/checkin/start')
  async startCheckin(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.startCheckin(req.user, id),
    };
  }

  @Get(':id/live')
  async live(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { success: true, data: await this.events.liveCode(req.user, id) };
  }

  @Post(':id/check')
  async check(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CheckQciOpenEventDto,
  ) {
    return { success: true, data: await this.events.check(req.user, id, dto) };
  }

  @Post(':id/roster/:regId/present')
  async present(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('regId', ParseUUIDPipe) regId: string,
  ) {
    return {
      success: true,
      data: await this.events.markPresent(req.user, id, regId),
    };
  }

  @Post(':id/roster/:regId/marshal')
  async marshal(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('regId', ParseUUIDPipe) regId: string,
    @Body() dto: MarshalQciOpenEventDto,
  ) {
    return {
      success: true,
      data: await this.events.setMarshal(req.user, id, regId, dto.on === true),
    };
  }

  @Post(':id/roster/:regId/remove')
  async removeFromRoster(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('regId', ParseUUIDPipe) regId: string,
  ) {
    return {
      success: true,
      data: await this.events.removeRegistration(req.user, id, regId),
    };
  }

  @Post(':id/end')
  async end(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { success: true, data: await this.events.endEvent(req.user, id) };
  }

  @Post(':id/checkout/extend')
  async extendCheckout(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.extendCheckout(req.user, id),
    };
  }

  /* ---- phase 3: the record (lead) and proof (students) ---- */

  @Patch(':id/record')
  async saveRecord(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveQciRecordDto,
  ) {
    return {
      success: true,
      data: await this.events.saveRecord(req.user, id, dto),
    };
  }

  @Post(':id/record/evidence/presign')
  async presignRecord(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QciPresignDto,
  ) {
    return {
      success: true,
      data: await this.events.presignRecordEvidence(req.user, id, dto),
    };
  }

  @Post(':id/record/decisions')
  async decisions(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QciDecisionsDto,
  ) {
    return { success: true, data: await this.events.decide(req.user, id, dto) };
  }

  @Post(':id/record/submit')
  async submitRecord(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.submitRecord(req.user, id),
    };
  }

  @Post(':id/proof/presign')
  async presignProof(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QciPresignDto,
  ) {
    return {
      success: true,
      data: await this.events.presignProof(req.user, id, dto),
    };
  }

  @Post(':id/proof')
  async proof(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QciProofDto,
  ) {
    return {
      success: true,
      data: await this.events.saveProof(req.user, id, dto),
    };
  }
}

/** Faculty side: endorse (or send back) before registration opens. */
@Controller('faculty/quick-work/open-events')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.FACULTY)
export class FacultyQciOpenEventController {
  constructor(private readonly events: QciOpenEventService) {}

  @Get()
  async list(@Request() req: AuthedRequest) {
    return { success: true, data: await this.events.listForFaculty(req.user) };
  }

  @Get('pending-count')
  async pending(@Request() req: AuthedRequest) {
    return {
      success: true,
      data: await this.events.countPendingForFaculty(req.user),
    };
  }

  @Get(':id')
  async get(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.getForFaculty(req.user, id),
    };
  }

  @Post(':id/endorse')
  async endorse(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EndorseQciOpenEventDto,
  ) {
    return {
      success: true,
      data: await this.events.endorse(req.user, id, dto),
    };
  }

  /* ---- phase 3: review the record ---- */

  @Post(':id/roster/:regId/reject')
  async reject(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('regId', ParseUUIDPipe) regId: string,
    @Body() dto: QciFacultyRejectDto,
  ) {
    return {
      success: true,
      data: await this.events.facultyReject(
        req.user,
        id,
        regId,
        dto.on === true,
      ),
    };
  }

  @Post(':id/review')
  async review(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QciReviewDto,
  ) {
    return {
      success: true,
      data: await this.events.facultyReview(req.user, id, dto),
    };
  }
}

/** CIEL PK Super Admin: every sent open event, read-only until the record reaches final approval. */
@Controller('admin/quick-work/open-events')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class AdminQciOpenEventController {
  constructor(private readonly events: QciOpenEventService) {}

  @Get()
  async list() {
    return { success: true, data: await this.events.adminList() };
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.events.adminGet(id) };
  }

  /** Final approval (credits the hours) or return to faculty. */
  @Post(':id/decision')
  async decision(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: QciReviewDto,
  ) {
    return {
      success: true,
      data: await this.events.cielDecide(req.user.id, id, dto),
    };
  }

  @Post(':id/host/resend')
  async resendHost(
    @Request() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return {
      success: true,
      data: await this.events.adminResendHost(req.user.id, id),
    };
  }
}

/**
 * The named host organisation confirms the event took place: a secure link (48-hex token) and a
 * one-time code from the email. No account. Five wrong codes lock it until CIEL PK sends a new one.
 */
@Controller('public/qci/host')
export class PublicQciHostController {
  constructor(private readonly events: QciOpenEventService) {}

  @Get(':token')
  async view(@Param('token') token: string) {
    return { success: true, data: await this.events.hostView(token) };
  }

  @Post(':token/confirm')
  async confirm(@Param('token') token: string, @Body() dto: QciHostConfirmDto) {
    return {
      success: true,
      data: await this.events.hostConfirm(token, dto.code),
    };
  }
}

/**
 * The coordinating faculty member decides from the endorsement email without signing in: a secure
 * link (48-hex token, new on every send) to endorse, ask for changes, or reject. It acts as the
 * faculty account the event was sent to, and only while the event waits for endorsement.
 */
@Controller('public/qci/endorse')
export class PublicQciEndorseController {
  constructor(private readonly events: QciOpenEventService) {}

  @Get(':token')
  async view(@Param('token') token: string) {
    return { success: true, data: await this.events.endorseLinkView(token) };
  }

  @Post(':token/decide')
  async decide(
    @Param('token') token: string,
    @Body() dto: EndorseQciOpenEventDto,
  ) {
    return {
      success: true,
      data: await this.events.endorseLinkDecide(token, dto),
    };
  }
}
