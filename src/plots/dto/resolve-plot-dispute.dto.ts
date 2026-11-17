import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ResolvePlotDisputeDto {
  @IsString()
  @IsNotEmpty({ message: 'Resolution note is required' })
  @MaxLength(500, { message: 'Resolution note must not exceed 500 characters' })
  note: string;
}
