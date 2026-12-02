import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entity';
import { FacultyUniversityConfirmation } from '../users/entities/faculty-university-confirmation.entity';
import { AttendanceLog } from '../engagement/entities/attendance-log.entity';
import { MailModule } from '../mail/mail.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { FacultyUniversityScopeModule } from '../faculty-university-scope/faculty-university-scope.module';
import { QuickWorkLog } from './entities/quick-work-log.entity';
import { QuickWorkParticipant } from './entities/quick-work-participant.entity';
import { QuickWorkPendingInvite } from './entities/quick-work-pending-invite.entity';
import { QuickWorkService } from './quick-work.service';
import { QuickImpactPartnerService } from './quick-impact-partner.service';
import {
  QciOpenEvent,
  QciOpenEventRegistration,
} from './open-event/qci-open-event.entity';
import { QciOpenEventService } from './open-event/qci-open-event.service';
import {
  AdminQciOpenEventController,
  FacultyQciOpenEventController,
  PublicQciEndorseController,
  PublicQciHostController,
  QciOpenEventController,
} from './open-event/qci-open-event.controller';
import {
  AdminQuickWorkController,
  FacultyQuickWorkController,
  QuickWorkCertificateController,
  QuickWorkEmailResponseController,
  QuickWorkFacultyEmailReviewController,
  QuickWorkController,
  PartnerQuickImpactController,
} from './quick-work.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      QuickWorkLog,
      QuickWorkParticipant,
      QuickWorkPendingInvite,
      QciOpenEvent,
      QciOpenEventRegistration,
      User,
      FacultyUniversityConfirmation,
      AttendanceLog,
    ]),
    MailModule,
    NotificationsModule,
    AuditLogsModule,
    FacultyUniversityScopeModule,
  ],
  controllers: [
    QuickWorkCertificateController,
    QuickWorkEmailResponseController,
    QuickWorkFacultyEmailReviewController,
    QciOpenEventController,
    FacultyQciOpenEventController,
    AdminQciOpenEventController,
    PublicQciHostController,
    PublicQciEndorseController,
    QuickWorkController,
    FacultyQuickWorkController,
    AdminQuickWorkController,
    PartnerQuickImpactController,
  ],
  providers: [QuickWorkService, QuickImpactPartnerService, QciOpenEventService],
})
export class QuickWorkModule {}
