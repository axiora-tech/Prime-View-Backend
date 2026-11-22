import { IsString, IsNotEmpty, IsOptional, Matches, IsNumber, IsEmail } from 'class-validator';
import { Type } from 'class-transformer';

export class CreateMinimalBookingDto {
  @IsString()
  @IsNotEmpty()
  plotId: string;

  @IsString()
  @IsNotEmpty()
  customerName: string;

  @IsString()
  @IsNotEmpty()
  city: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^(?:0\d{10}|0\d{3}-\d{7}|\+92\d{10})$/, {
    message: 'Customer phone number must follow Pakistani format (e.g. 03001234567 or 0300-1234567).',
  })
  phone: string;

  @IsString()
  @IsOptional()
  @Matches(/^(?:\d{13}|\d{5}-\d{7}-\d{1})$/, {
    message: 'CNIC must be 13 digits (e.g. 12345-1234567-1 or 1234512345671).',
  })
  cnic?: string;

  @IsString()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  paymentReference?: string;

  @IsString()
  @IsOptional()
  paymentMethod?: string;

  @IsString()
  @IsOptional()
  initialPaymentType?: string;

  @IsString()
  @IsOptional()
  receiptFileUrl?: string;

  @IsString()
  @IsOptional()
  receiptStorageKey?: string;

  @IsString()
  @IsOptional()
  nokCnic?: string;

  @IsString()
  @IsOptional()
  lockToken?: string;

  @IsString()
  @IsOptional()
  reservationId?: string;

  @IsString()
  @IsOptional()
  customerId?: string;

  @IsString()
  @IsOptional()
  matchedCustomerId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  plotPrice?: number;
}
