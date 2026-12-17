import { ApiProperty } from '@nestjs/swagger';
import { UserDto } from '../../users/dto/user.dto.js';

export class LoginResponseDto {
  @ApiProperty({ example: 'Signed in successfully.' })
  message: string;

  @ApiProperty({ type: UserDto })
  data: UserDto;
}
