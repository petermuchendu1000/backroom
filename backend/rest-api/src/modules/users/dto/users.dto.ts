import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean } from 'class-validator';

/**
 * The last-seen privacy switch.
 *
 * Owner decision D4 makes this RECIPROCAL: setting it false both hides this
 * user's last_seen_at from everyone else and stops this user reading anyone
 * else's. There is deliberately no way to be hidden and still look.
 */
export class UpdateLastSeenSettingDto {
  @ApiProperty({
    description:
      'Whether this account participates in last-seen at all. False hides ' +
      'your last_seen_at from others AND hides theirs from you.',
    example: false,
  })
  // main.ts:28-32 turns on enableImplicitConversion globally, which runs this
  // property through Boolean(): the JSON STRING "false" arrives as `true`, and
  // so does "sometimes". On a privacy switch that coercion fails open — a
  // client that stringifies its booleans would silently switch last-seen back
  // on. Reading the untouched source value here puts the raw type back in
  // front of @IsBoolean, so anything that is not a real boolean is a 400.
  @Transform(({ obj }) => obj.lastSeenEnabled, { toClassOnly: true })
  @IsBoolean()
  lastSeenEnabled: boolean;
}
