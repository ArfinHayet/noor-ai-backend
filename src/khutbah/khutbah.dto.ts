import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';
import { ADMIN_ARCHIVE_NOTICE_VERSION, MAX_SEQUENCE, MAX_SESSION_MS } from './khutbah.config';
import { Gap, KHUTBAH_TARGET_LANGUAGE_CODES, TargetLanguage } from './khutbah.types';

const parseInteger = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;

export class CreateSessionDto {
  @IsUUID('4') sessionId: string;
  @IsIn(['ar']) sourceLanguage: 'ar';
  @IsIn(KHUTBAH_TARGET_LANGUAGE_CODES) targetLanguage: TargetLanguage;
  @IsString() @Matches(/^[A-Za-z0-9_-]{43}$/) refToken: string;
  @IsString() @Length(1, 2048) captchaToken: string;
  @IsOptional() @IsBoolean() retainTranscript?: boolean;
  @IsOptional() @IsIn([ADMIN_ARCHIVE_NOTICE_VERSION]) adminArchiveNoticeVersion?: typeof ADMIN_ARCHIVE_NOTICE_VERSION;
}

export class ChunkDto {
  @Transform(parseInteger) @IsInt() @Min(1) @Max(MAX_SEQUENCE) sequence: number;
  @Transform(parseInteger) @IsInt() @Min(0) @Max(MAX_SESSION_MS) startTimeMs: number;
  @Transform(parseInteger) @IsInt() @Min(1) @Max(MAX_SESSION_MS) endTimeMs: number;
  @Transform(parseInteger) @IsInt() @Min(0) @Max(20_000) overlapDurationMs: number;
  @IsOptional() @Transform(parseInteger) @IsInt() @Min(0) @Max(2_700_000) queueDelayMs?: number;
  @IsOptional() @Transform(parseInteger) @IsInt() @Min(0) @Max(100) retryCount?: number;
}

export class GapDto implements Gap {
  @IsInt() @Min(1) @Max(MAX_SEQUENCE) firstSequence: number;
  @IsInt() @Min(1) @Max(MAX_SEQUENCE) lastSequence: number;
  @IsInt() @Min(0) @Max(MAX_SESSION_MS) startTimeMs: number;
  @IsInt() @Min(1) @Max(MAX_SESSION_MS) endTimeMs: number;
  @IsIn(['silence', 'interrupted', 'queue_overflow', 'upload_failed']) reason: Gap['reason'];
}

export class EndSessionDto {
  @IsIn(['drain', 'cancel']) mode: 'drain' | 'cancel';
}
