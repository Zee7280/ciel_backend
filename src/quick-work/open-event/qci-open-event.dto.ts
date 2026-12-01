import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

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
  @IsIn(['endorse', 'return'])
  action: 'endorse' | 'return';

  /** Needed when the event goes back to the lead. */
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
