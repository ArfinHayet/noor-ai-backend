import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MessageLogEntity } from '../entities/message-log.entity';

export interface MessageLogListParams {
  page: number;
  limit: number;
  userId?: string;
  ipAddress?: string;
}

export interface MessageLogListResult {
  items: MessageLogEntity[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface DailyQuestionCount {
  date: string;
  count: number;
}

export interface QuestionStatsResult {
  days: number;
  timeZone: string;
  totalQuestions: number;
  series: DailyQuestionCount[];
}

@Injectable()
export class MessageLogService {
  constructor(
    @InjectRepository(MessageLogEntity)
    private readonly repo: Repository<MessageLogEntity>,
  ) {}

  async log(data: {
    userId: string;
    ipAddress: string;
    message: string;
    response: string | null;
    source: string;
    failureReason?: string | null;
  }): Promise<void> {
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await this.repo.insert(this.repo.create(data));
        return;
      } catch (error) {
        const isLastAttempt = attempt === maxAttempts;

        console.error('Failed to log message:', {
          attempt,
          maxAttempts,
          data,
          error: error instanceof Error ? error.message : error,
        });

        if (isLastAttempt) {
          throw error;
        }

        await this.delay(attempt * 100);
      }
    }
  }

  async list(params: MessageLogListParams): Promise<MessageLogListResult> {
    const page = Math.max(1, params.page);
    const limit = Math.min(Math.max(1, params.limit), 100);
    const query = this.repo
      .createQueryBuilder('log')
      .orderBy('log.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    if (params.userId) {
      query.andWhere('log.userId ILIKE :userId', { userId: `%${params.userId}%` });
    }

    if (params.ipAddress) {
      query.andWhere('log.ipAddress ILIKE :ipAddress', { ipAddress: `%${params.ipAddress}%` });
    }

    const [items, total] = await query.getManyAndCount();

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getQuestionStats(days: number): Promise<QuestionStatsResult> {
    const timeZone = 'Asia/Dhaka';
    const rows: Array<{ date: string; count: string }> = await this.repo.query(
      `
      WITH bounds AS (
        SELECT
          (CURRENT_TIMESTAMP AT TIME ZONE $2)::date
            - ($1::integer - 1) AS start_date,
          (CURRENT_TIMESTAMP AT TIME ZONE $2)::date AS end_date
      ),
      dates AS (
        SELECT bounds.start_date + offsets.day_offset AS date
        FROM bounds
        CROSS JOIN generate_series(
          0, $1::integer - 1
        ) AS offsets(day_offset)
      ),
      counts AS (
        SELECT
          (logs."createdAt" AT TIME ZONE $2)::date AS date,
          COUNT(*) AS count
        FROM message_logs logs
        CROSS JOIN bounds
        WHERE logs."createdAt" >=
          (bounds.start_date::timestamp AT TIME ZONE $2)
          AND logs."createdAt" <
          ((bounds.end_date + 1)::timestamp AT TIME ZONE $2)
          AND logs.source <> 'summary'
        GROUP BY 1
      )
      SELECT
        to_char(dates.date, 'YYYY-MM-DD') AS date,
        COALESCE(counts.count, 0)::text AS count
      FROM dates
      LEFT JOIN counts ON counts.date = dates.date
      ORDER BY dates.date
      `,
      [days, timeZone],
    );
    const series = rows.map((row) => ({
      date: row.date,
      count: Number(row.count),
    }));

    return {
      days,
      timeZone,
      totalQuestions: series.reduce((sum, day) => sum + day.count, 0),
      series,
    };
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
