import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { UpdateLastSeenSettingDto } from './dto/users.dto';
import { UsersService } from './users.service';

@ApiTags('users')
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  /**
   * Delete Account. Irreversible and self-service: the id comes from the
   * bearer token, never from the body or the path, so there is no shape of
   * this request that deletes somebody else.
   */
  @Delete('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete this account and its data' })
  @ApiResponse({ status: 200, description: 'Account deleted' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async deleteMe(@Req() req: any) {
    return this.users.deleteAccount(req.user.id);
  }

  /** Turn last-seen on or off for this account. Reciprocal — see D4. */
  @Patch('me/last-seen')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Set last-seen participation (reciprocal)' })
  @ApiResponse({ status: 200, description: 'Setting stored' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async setLastSeen(@Req() req: any, @Body() dto: UpdateLastSeenSettingDto) {
    return this.users.setLastSeenEnabled(req.user.id, dto.lastSeenEnabled);
  }

  /**
   * Another user's last seen, or null when either side has opted out.
   *
   * NOTE for the client: this route takes a uuid, so GET /users/me/last-seen
   * is a 400, not a read of your own setting. There is no self-read route yet.
   */
  @Get(':id/last-seen')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Read a user's last seen, subject to D4" })
  @ApiResponse({ status: 200, description: 'Last seen, or null when gated' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async lastSeen(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.users.lastSeenFor(req.user.id, id);
  }
}
