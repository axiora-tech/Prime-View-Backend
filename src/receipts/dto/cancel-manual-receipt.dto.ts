import { IsString, IsNotEmpty } from 'class-validator';

export class CancelManualReceiptDto {
  @IsString()
  @IsNotEmpty({ message: 'Cancellation reason is required' })
  reason: string;
}
