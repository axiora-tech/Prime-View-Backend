import { IsString, IsNotEmpty } from 'class-validator';

export class RejectBookingRequestDto {
  @IsString()
  @IsNotEmpty()
  reason: string;
}
