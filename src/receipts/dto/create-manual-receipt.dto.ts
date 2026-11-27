import {
  IsString,
  IsNotEmpty,
  IsNumber,
  Min,
  Max,
  IsOptional,
  IsIn,
  MaxLength,
} from 'class-validator';

export class CreateManualReceiptDto {
  @IsOptional()
  @IsString()
  @IsIn(['CUSTOM', 'AUTO', 'custom', 'auto'], {
    message: 'receiptNumberMode must be either CUSTOM or AUTO',
  })
  receiptNumberMode?: 'CUSTOM' | 'AUTO' | 'custom' | 'auto';

  @IsOptional()
  @IsString()
  @MaxLength(60, { message: 'Receipt number cannot exceed 60 characters' })
  slipNumber?: string;

  @IsString()
  @IsNotEmpty()
  receiptDate: string; // YYYY-MM-DD format (no future dates)

  @IsString()
  @IsIn(['Cash', 'Bank', 'Cheque'], {
    message: 'paymentMode must be Cash, Bank, or Cheque',
  })
  paymentMode: 'Cash' | 'Bank' | 'Cheque';

  @IsOptional()
  @IsString()
  bankName?: string; // Required if paymentMode is Bank or Cheque

  @IsOptional()
  @IsString()
  transactionReference?: string;

  @IsOptional()
  @IsString()
  depositDate?: string;

  @IsString()
  @IsNotEmpty({ message: 'Member name is required' })
  memberName: string;

  @IsOptional()
  @IsString()
  fatherOrHusbandName?: string;

  @IsOptional()
  @IsString()
  cnic?: string;

  @IsOptional()
  @IsString()
  membershipNumber?: string;

  @IsOptional()
  @IsString()
  bookingOrFileNumber?: string;

  @IsOptional()
  @IsString()
  plotNumber?: string;

  @IsOptional()
  @IsString()
  blockName?: string;

  @IsOptional()
  @IsString()
  plotSize?: string;

  @IsOptional()
  @IsString()
  plotType?: string; // 'Residential' | 'Commercial' | 'Farm Houses'

  @IsString()
  @IsNotEmpty({ message: 'Payment category is required' })
  paymentCategory: string; // Installment | Booking | Down Payment | Full settlement | Transfer Fee | Other

  @IsOptional()
  @IsString()
  @MaxLength(40, { message: 'Other category label cannot exceed 40 characters' })
  otherCategoryLabel?: string; // Required if paymentCategory is Other

  @IsOptional()
  @IsString()
  membershipPlan?: string; // 'Full Payment' | 'Installments'

  @IsString()
  @IsNotEmpty({ message: 'On Account Of line is required' })
  @MaxLength(300, { message: 'On Account Of line cannot exceed 300 characters' })
  onAccountOf: string;

  @IsNumber()
  @Min(1, { message: 'Amount must be greater than 0' })
  @Max(500000000, { message: 'Amount cannot exceed sensible maximum of PKR 500,000,000' })
  amount: number;
}
