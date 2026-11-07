import { IsString, IsNotEmpty, IsNumber, Min, IsOptional, IsIn } from 'class-validator';

export class PresignedUrlDto {
  @IsString()
  @IsNotEmpty()
  bucket: string;

  @IsString()
  @IsNotEmpty()
  fileName: string;

  @IsString()
  @IsNotEmpty()
  fileType: string;

  @IsNumber()
  @Min(1)
  fileSizeKb: number;

  @IsOptional()
  @IsString()
  @IsIn(['plans', 'events'])
  section?: 'plans' | 'events';

  @IsOptional()
  @IsString()
  contentId?: string;

  @IsOptional()
  @IsString()
  @IsIn(['cover', 'gallery', 'svg'])
  purpose?: 'cover' | 'gallery' | 'svg';
}
