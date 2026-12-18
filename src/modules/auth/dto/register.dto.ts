import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsNotEmpty,
  IsPhoneNumber,
  IsString,
  IsStrongPassword,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

export const PASSWORD_MIN_LENGTH = 8;
/** Bounds the hashing work an attacker can trigger with a huge password. */
export const PASSWORD_MAX_LENGTH = 128;

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Emails are stored trimmed and lowercased (see the User model). */
export const normalizeEmail = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toLowerCase() : value;

/**
 * Strength rules of an account password, shared by registration and password
 * reset. Deliberately not trimmed: leading or trailing spaces are part of it.
 */
export function IsAccountPassword(): PropertyDecorator {
  return applyDecorators(
    IsString(),
    MaxLength(PASSWORD_MAX_LENGTH),
    IsStrongPassword(
      {
        minLength: PASSWORD_MIN_LENGTH,
        minLowercase: 1,
        minUppercase: 1,
        minNumbers: 1,
        minSymbols: 0,
      },
      {
        message:
          '$property must be at least 8 characters long and contain an uppercase letter, a lowercase letter and a digit',
      },
    ),
  );
}

/** E.164: "+", a non-zero country code digit, 8 to 15 digits in total. */
const E164 = /^\+[1-9]\d{7,14}$/;

export class RegisterDto {
  @ApiProperty({ example: 'Victory', maxLength: 100 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  readonly firstName: string;

  @ApiProperty({ example: 'Deo', maxLength: 100 })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  readonly lastName: string;

  @ApiProperty({
    example: 'victory.deo@example.com',
    description: 'Trimmed and lowercased before being stored.',
    maxLength: 254,
  })
  @Transform(normalizeEmail)
  @IsEmail()
  @MaxLength(254)
  readonly email: string;

  @ApiProperty({
    example: '+243812345678',
    description:
      'International E.164 format. Spaces, dashes, dots and parentheses are removed.',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/[\s\-.()]/g, '') : value,
  )
  @Matches(E164, {
    message: 'phone must be in E.164 format, e.g. +243812345678',
  })
  @IsPhoneNumber(undefined, { message: 'phone must be a valid phone number' })
  readonly phone: string;

  @ApiProperty({
    format: 'uuid',
    example: '019a6b1c-2d3e-7f40-8a51-6b7c8d9e0f12',
    description: 'Id of a province, as listed by GET /provinces.',
  })
  @IsUUID('all')
  readonly provinceId: string;

  @ApiProperty({
    example: 'Lubumbashi',
    minLength: 1,
    maxLength: 100,
    description: 'Free text, trimmed.',
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  readonly city: string;

  @ApiProperty({
    format: 'password',
    example: 'Str0ngPassword',
    minLength: PASSWORD_MIN_LENGTH,
    maxLength: PASSWORD_MAX_LENGTH,
    description:
      'At least 8 characters, with an uppercase letter, a lowercase letter and a digit. Not trimmed.',
  })
  @IsAccountPassword()
  readonly password: string;
}
