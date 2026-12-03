import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FacultyReportsController } from './faculty-reports.controller';
import { FacultyReportsService } from '../reports/faculty-reports.service';
import { FacultyController } from './faculty.controller';
import { FacultyDashboardController } from './faculty-dashboard.controller';
import { FacultyService } from './faculty.service';
import { StudentReport } from '../reports/entities/student-report.entity';
import { AttendanceLog } from '../engagement/entities/attendance-log.entity';
import { User } from '../users/entities/user.entity';
import { Opportunity } from '../opportunities/entities/opportunity.entity';
import { Participation } from '../engagement/entities/participant.entity';
import { Timesheet } from '../timesheets/entities/timesheet.entity';
import { OpportunityApplication } from '../opportunities/entities/opportunity-application.entity';
import { OpportunitiesModule } from '../opportunities/opportunities.module';
import { FacultyApplicationsController } from './faculty-applications.controller';
import { FacultyUniversityScopeModule } from '../faculty-university-scope/faculty-university-scope.module';
import { StudentsModule } from '../students/students.module';
import { CommunityAwardModule } from '../reports/community-award.module';
import { NpeRankingModule } from '../ranking/npe-ranking.module';
import { FacultyCommunityServiceController } from './faculty-community-service.controller';
import { AiModule } from '../ai/ai.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReportRemindersModule } from '../report-reminders/report-reminders.module';
import { CiiR3FormatMigrationService } from '../reports/cii-r3-format-migration.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      StudentReport,
      AttendanceLog,
      User,
      Opportunity,
      Participation,
      Timesheet,
      OpportunityApplication,
    ]),
    OpportunitiesModule,
    FacultyUniversityScopeModule,
    StudentsModule,
    CommunityAwardModule,
    NpeRankingModule,
    AiModule,
    NotificationsModule,
    ReportRemindersModule,
  ],
  controllers: [
    FacultyReportsController,
    FacultyCommunityServiceController,
    FacultyController,
    FacultyDashboardController,
    FacultyApplicationsController,
  ],
  providers: [
    FacultyReportsService,
    FacultyService,
    // Boot-time, one-time: approved reports into the R3 CII record format (no AI, no score change).
    CiiR3FormatMigrationService,
  ],
  exports: [FacultyReportsService, FacultyService],
})
export class FacultyModule {}
