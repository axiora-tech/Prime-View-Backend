import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ApplyPlotDisputeDto {
  @IsString()
  @IsNotEmpty({ message: 'Dispute reason is required' })
  @MaxLength(500, { message: 'Dispute reason must not exceed 500 characters' })
  reason: string;
}
