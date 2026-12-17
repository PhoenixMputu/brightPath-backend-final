import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, Matches, MaxLength } from 'class-validator';
import { OTP_LENGTH } from '../otp.service.js';
import { normalizeEmail } from './register.dto.js';
import { OTP_PATTERN } from './verify-email.dto.js';

export class VerifyLoginDto {
  @ApiProperty({
    example: 'victory.deo@example.com',
    description: 'The email used to sign in. Trimmed and lowercased.',
    maxLength: 254,
  })
  @Transform(normalizeEmail)
  @IsEmail()
  @MaxLength(254)
  readonly email: string;

  @ApiProperty({
    example: '042137',
    description: `The ${OTP_LENGTH}-digit sign-in code received by email.`,
    pattern: OTP_PATTERN,
  })
  @IsString()
  @Matches(new RegExp(OTP_PATTERN), {
    message: `code must be a ${OTP_LENGTH}-digit string`,
  })
  readonly code: string;
}
