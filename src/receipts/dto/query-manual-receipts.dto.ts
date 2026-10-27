import { IsOptional, IsString, IsIn } from 'class-validator';

export class QueryManualReceiptsDto {
  @IsOptional()
  page?: string | number;

  @IsOptional()
  pageSize?: string | number;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsIn(['all', 'issued', 'cancelled'])
  status?: 'all' | 'issued' | 'cancelled';
}
