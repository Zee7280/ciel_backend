import { IsOptional, IsString, MaxLength } from 'class-validator';

/** CIEL PK approving the partner step for the partner: how the partner confirmed (required by the
 * service, kept on the approval history). */
export class AdminApproveForPartnerDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}
