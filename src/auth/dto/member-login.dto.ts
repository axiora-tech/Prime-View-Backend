import { IsNotEmpty, IsOptional, IsString } from 'class-validator';

export class MemberLoginDto {
  @IsString()
  @IsNotEmpty({ message: 'Membership number or username is required.' })
  membershipNo: string;

  @IsString()
  @IsNotEmpty({ message: 'Password is required.' })
  password: string;

  @IsOptional()
  @IsString()
  turnstileToken?: string;
}
