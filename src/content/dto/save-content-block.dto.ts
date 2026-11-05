import { IsString, IsOptional, IsObject, IsInt, Min, IsNotEmpty } from 'class-validator';

export class SaveContentBlockDto {
  @IsNotEmpty({ message: 'version is required for optimistic concurrency control' })
  @IsInt({ message: 'version must be an integer' })
  @Min(1, { message: 'version must be at least 1' })
  version: number;

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  subtitle?: string;

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @IsString()
  content?: string;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, any>;
}
