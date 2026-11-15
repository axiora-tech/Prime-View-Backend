import { IsString, IsNotEmpty, IsOptional, ValidateNested, Matches, IsNumber } from 'class-validator';
import { Type } from 'class-transformer';
import { InstallmentPlanDto } from '../../plots/dto/book-plot.dto';

export class CreateCustomerWithBookingDto {
  @IsString()
  @IsOptional()
  customerId?: string;

  @IsString()
  @IsNotEmpty()
  plotId: string;

  @IsString()
  @IsNotEmpty()
  paymentType: 'one_time' | 'installment';

  @IsString()
  @IsNotEmpty()
  membershipNo: string;

  @IsString()
  @IsNotEmpty()
  fullName: string;

  @IsString()
  @IsNotEmpty()
  fatherOrHusbandName: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^(?:\d{13}|\d{5}-\d{7}-\d{1})$/, {
    message: 'Customer CNIC must be 13 digits (e.g. 12345-1234567-1 or 1234512345671).',
  })
  cnic: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^(?:0\d{10}|0\d{3}-\d{7})$/, {
    message: 'Phone number cannot be greater than 11 digits and must follow 03XXXXXXXXX or 03XX-XXXXXXX format.',
  })
  phone: string;

  @IsString()
  @IsOptional()
  email?: string;

  @IsString()
  @IsNotEmpty()
  mailingAddress: string;

  @IsString()
  @IsNotEmpty()
  nokName: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^(?:\d{13}|\d{5}-\d{7}-\d{1})$/, {
    message: 'Nominee CNIC must be 13 digits (e.g. 12345-1234567-1 or 1234512345671).',
  })
  nokCnic: string;

  @ValidateNested()
  @Type(() => InstallmentPlanDto)
  @IsOptional()
  installmentPlan?: InstallmentPlanDto;

  @IsString()
  @IsOptional()
  portalPassword?: string;

  @IsString()
  @IsOptional()
  paperInstallmentRef?: string;

  @IsString()
  @IsOptional()
  lockToken?: string;

  @IsString()
  @IsOptional()
  reservationId?: string;

  @IsString()
  @IsOptional()
  applicantPhotoUrl?: string;

  @IsString()
  @IsOptional()
  cnicCopyUrl?: string;

  @IsString()
  @IsOptional()
  nokCnicCopyUrl?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  plotPrice?: number;
}
