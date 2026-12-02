import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { QuickWorkEvidenceDto } from '../dto/quick-work.dto';

/** A draft save: every field optional; the full check runs when the lead sends it to faculty. */
export class SaveQciOpenEventDto {
  @IsOptional() @IsString() @MaxLength(160) title?: string;
  @IsOptional() @IsString() @MaxLength(60) activityType?: string;
  @IsOptional() @IsString() @MaxLength(120) activityTypeOther?: string;
  @IsOptional() @IsString() @MaxLength(10) eventDate?: string;
  @IsOptional() @IsString() @MaxLength(5) startTime?: string;
  @IsOptional() @IsString() @MaxLength(5) endTime?: string;
  @IsOptional() @IsBoolean() online?: boolean;
  @IsOptional() @IsString() @MaxLength(200) location?: string;
  @IsOptional() @IsString() @MaxLength(60) locationPin?: string;
  @IsOptional() @IsInt() @Min(0) @Max(5000) radiusMeters?: number;
  @IsOptional() @IsString() @MaxLength(160) host?: string;
  @IsOptional() @IsString() @MaxLength(120) hostEmail?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(17)
  @IsInt({ each: true })
  sdgs?: number[];
  @IsOptional() @IsInt() @Min(0) @Max(100000) capacity?: number;
  @IsOptional() @IsIn(['university', 'any']) audience?: 'university' | 'any';
  @IsOptional() @IsInt() @Min(0) @Max(1440) breakMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(240) checkInOpensBefore?: number;
  @IsOptional() @IsString() @MaxLength(8) checkInCloses?: string;
  @IsOptional() @IsString() @MaxLength(8) checkOutOpens?: string;
  @IsOptional() @IsInt() @Min(0) @Max(240) checkOutClosesAfter?: number;
  @IsOptional() @IsString() @MaxLength(60) leadStudentId?: string;
  @IsOptional() @IsString() @MaxLength(120) university?: string;
  @IsOptional() @IsString() @MaxLength(120) department?: string;
  @IsOptional() @IsString() @MaxLength(100) facultyName?: string;
  @IsOptional() @IsString() @MaxLength(120) facultyEmail?: string;
}

export class EndorseQciOpenEventDto {
  /** endorse: registration opens. return: back to the lead to revise. reject: final, never opens. */
  @IsIn(['endorse', 'return', 'reject'])
  action: 'endorse' | 'return' | 'reject';

  /** Needed when the event goes back to the lead or is rejected. */
  @IsOptional()
  @IsString()
  @MaxLength(400)
  note?: string;
}

export class RegisterQciOpenEventDto {
  /** "I agree that my attendance is recorded … and I will add my own photo as proof." */
  @IsBoolean()
  consent: boolean;

  @IsOptional()
  @IsBoolean()
  whatsappReminders?: boolean;
}

/** A student's scan of the live code (phase 2). Coordinates are used for the radius check only. */
export class CheckQciOpenEventDto {
  @IsIn(['in', 'out'])
  kind: 'in' | 'out';

  @IsString()
  @MaxLength(12)
  code: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  /** Random id the browser keeps for this phone (one phone per account). */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  deviceId?: string;

  /** Walk-in: register at the venue in the same step (needs consent). */
  @IsOptional()
  @IsBoolean()
  consent?: boolean;

  @IsOptional()
  @IsBoolean()
  whatsappReminders?: boolean;
}

export class MarshalQciOpenEventDto {
  @IsBoolean()
  on: boolean;
}

/* ---------------- phase 3 ---------------- */

/** The lead's event record (autosaved while the proof window is open). */
export class SaveQciRecordDto {
  @IsOptional() @IsString() @MaxLength(1000) summary?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  peopleTarget?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  peopleReached?: number | null;

  @IsOptional()
  @IsIn(['Faculty, University & CIEL PK only', 'Public with consent'])
  visibility?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => QuickWorkEvidenceDto)
  evidence?: QuickWorkEvidenceDto[];

  @IsOptional() @IsBoolean() consent?: boolean;
  @IsOptional() @IsBoolean() honest?: boolean;
}

export class QciPresignDto {
  @IsString() @MaxLength(200) filename: string;
  @IsString() @MaxLength(100) contentType: string;
  @IsInt() @Min(1) size: number;
}

export class QciDecisionItemDto {
  @IsString() @MaxLength(40) regId: string;

  @IsIn(['approved', 'rejected', ''])
  decision: 'approved' | 'rejected' | '';

  /** HH:MM the student left, where there was no check-out scan ("" clears it). */
  @IsOptional()
  @IsString()
  @Matches(/^(|([01]\d|2[0-3]):[0-5]\d)$/)
  leftAt?: string;
}

export class QciDecisionsDto {
  @IsArray()
  @ArrayMaxSize(600)
  @ValidateNested({ each: true })
  @Type(() => QciDecisionItemDto)
  items: QciDecisionItemDto[];
}

export class QciProofDto {
  @IsString() @MaxLength(1000) url: string;
  @IsString() @MaxLength(200) name: string;
  @IsString() @MaxLength(60) type: string;
  @IsInt() @Min(1) @Max(100 * 1024 * 1024) size: number;
  @IsString() @MaxLength(160) caption: string;
  @IsBoolean() honest: boolean;

  @IsOptional()
  @IsString()
  @Matches(/^([0-9a-f]{64})?$/)
  sha256?: string;
}

export class QciFacultyRejectDto {
  @IsBoolean() on: boolean;
}

export class QciReviewDto {
  @IsIn(['approve', 'return'])
  action: 'approve' | 'return';

  @IsOptional() @IsString() @MaxLength(400) note?: string;
  @IsOptional() @IsBoolean() confirm?: boolean;
}

export class QciHostConfirmDto {
  @IsString() @MaxLength(12) code: string;
}
