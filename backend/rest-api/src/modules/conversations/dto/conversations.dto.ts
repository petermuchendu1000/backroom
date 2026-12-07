import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateConversationDto {
  /**
   * The call this conversation comes from. The two members are derived from the
   * calls row, NOT from this request, so there is no peer id to forge here.
   */
  @ApiProperty({ description: 'The call this conversation comes from' })
  @IsUUID()
  callId!: string;

  /** The topic chosen at share time, copied onto the conversation. */
  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  topic?: string;
}

export class SendMessageDto {
  /**
   * The sender's own sequence number, allocated once at compose time and
   * reused on every retry. The server accepts exactly sent_n + 1; anything
   * lower is already_accepted and anything higher is out_of_order, and both
   * answers carry serverSentN so the client can renumber down.
   */
  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  n!: number;

  /**
   * The message text. 2000 characters is the column's own CHECK
   * (007_chat_threads.sql:278); validating it here makes an over-long message a
   * 400 instead of a 23514.
   */
  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  body?: string;

  /** A file already uploaded to this conversation by this sender. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  mediaId?: string;
}

export class WatermarkDto {
  /**
   * For /ack: the highest peer n this DEVICE has durably stored. For /read:
   * the highest peer n the HUMAN has had on screen. They are different numbers
   * written by different endpoints into different columns, and conflating them
   * is the F2 defect: a thread-open that reported the list's peer_sent_n as an
   * ack destroyed three undelivered messages.
   */
  @ApiProperty({ minimum: 0 })
  @IsInt()
  @Min(0)
  n!: number;
}
