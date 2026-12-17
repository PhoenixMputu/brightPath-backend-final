import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { normalizeEmail, PASSWORD_MAX_LENGTH } from './register.dto.js';

export class LoginDto {
  @ApiProperty({
    example: 'victory.deo@example.com',
    description: 'Trimmed and lowercased.',
    maxLength: 254,
  })
  @Transform(normalizeEmail)
  @IsEmail()
  @MaxLength(254)
  readonly email: string;

  @ApiProperty({
    format: 'password',
    example: 'Str0ngPassword',
    maxLength: PASSWORD_MAX_LENGTH,
    description: 'Not trimmed. The strength rules are not checked here.',
  })
  // Only bounded: a password set under older rules must still sign in.
  @IsString()
  @IsNotEmpty()
  @MaxLength(PASSWORD_MAX_LENGTH)
  readonly password: string;
}
