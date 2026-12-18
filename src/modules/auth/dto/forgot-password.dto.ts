import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, MaxLength } from 'class-validator';
import { normalizeEmail } from './register.dto.js';

export class ForgotPasswordDto {
  @ApiProperty({
    example: 'victory.deo@example.com',
    description: 'The email of the account. Trimmed and lowercased.',
    maxLength: 254,
  })
  @Transform(normalizeEmail)
  @IsEmail()
  @MaxLength(254)
  readonly email: string;
}
