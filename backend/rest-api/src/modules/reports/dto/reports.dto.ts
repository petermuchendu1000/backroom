import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/**
 * One message the reporter says they are reporting.
 *
 * The server looks this up in conversation_outbox and copies the body IF IT STILL HAS
 * IT. There is no body field here on purpose: a body in this object would be the
 * reporter's text arriving through the server_held door. The pasted route is
 * `pastedTranscript` below and it is stored under a different evidence_source.
 */
export class CitedMessageDto {
  /**
   * Who sent it. Not trusted as an identity claim — it is half of the outbox primary
   * key (conversation_id, sender_id, sender_n), and the lookup is scoped to the
   * conversation the caller is a member of, so a sender_id naming someone outside that
   * conversation simply finds no row.
   */
  @ApiProperty({ description: 'The sender of the message being cited' })
  @IsUUID()
  senderId!: string;

  /** That sender's own sequence number, the same n the send endpoint accepted. */
  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  n!: number;
}

/**
 * File a report about a conversation.
 *
 * WHAT IS DELIBERATELY ABSENT: reportedUserId. The reported party is derived from
 * conversation_members by FIND_REPORTABLE_CONVERSATION, never accepted from the client.
 * hub.go:1116-1131 records what happens when it is not derived: a callId is not a
 * secret, so a third party could manufacture a report naming someone they never spoke
 * to, and under D7 that record outlives both accounts and neither can remove it. With
 * ValidationPipe's forbidNonWhitelisted (src/main.ts:24-33) a smuggled reportedUserId is
 * a 400 rather than a field that gets quietly dropped.
 */
export class CreateReportDto {
  /** The conversation being reported. The caller must be a member; 403 otherwise. */
  @ApiProperty()
  @IsUUID()
  conversationId!: string;

  /** Why. reports.reason is NOT NULL (001_init.sql:238), so an empty string is a 400. */
  @ApiProperty({ minLength: 1, maxLength: 200 })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  reason!: string;

  /**
   * Free text from the reporter. 1000 is the column's own CHECK (001_init.sql:239);
   * validating it here makes an over-long report a 400 instead of a 23514.
   */
  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  details?: string;

  /** Mirrors hub.go's blockUser flag onto reports.block_requested. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  blockRequested?: boolean;

  /**
   * Messages the server may still hold. Each one that is still in the outbox is copied
   * as evidence_source 'server_held'; each one whose body has already been destroyed on
   * delivery comes back in notCopied as body_already_destroyed and writes no row.
   */
  @ApiPropertyOptional({ type: [CitedMessageDto], maxItems: 50 })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CitedMessageDto)
  citedMessages?: CitedMessageDto[];

  /**
   * Files in this conversation to copy. Each becomes a file evidence row with its own
   * evidence_path, its own sha256 over the copied bytes and its own byte_size, plus
   * 008's source_media_id naming the original.
   */
  @ApiPropertyOptional({ type: [String], maxItems: 20 })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsUUID(undefined, { each: true })
  citedMediaIds?: string[];

  /**
   * What the reporter pasted. Stored as evidence_source 'reporter_supplied' with
   * witnessed_by_server false in the envelope, because the server never saw it.
   *
   * It is a SEPARATE FIELD from citedMessages rather than a body on one, so that the
   * two sources cannot be conflated by a client filling in the wrong one: there is no
   * request shape in which pasted text reaches a server_held row.
   */
  @ApiPropertyOptional({ maxLength: 20000 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(20000)
  pastedTranscript?: string;
}
