import { ApiProperty } from '@nestjs/swagger';
import {
  IsAccountPassword,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from './register.dto.js';

export class ResetPasswordDto {
  @ApiProperty({
    format: 'password',
    example: 'N3wStr0ngPassword',
    minLength: PASSWORD_MIN_LENGTH,
    maxLength: PASSWORD_MAX_LENGTH,
    description:
      'Same rules as at registration: at least 8 characters, with an uppercase letter, a lowercase letter and a digit. Not trimmed.',
  })
  @IsAccountPassword()
  readonly newPassword: string;
}
