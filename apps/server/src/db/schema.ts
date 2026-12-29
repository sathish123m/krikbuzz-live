import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const userRoleEnum = pgEnum('user_role', ['fan', 'admin']);
export const matchStatusEnum = pgEnum('match_status', ['upcoming', 'live', 'completed']);
export const predictionBucketEnum = pgEnum('prediction_bucket', ['0-5', '6-10', '11+']);
export const matchSourceEnum = pgEnum('match_source', ['club', 'provider']);

export const rateLimitAttempts = pgTable(
  'rate_limit_attempts',
  {
    bucket: text('bucket').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('rate_limit_bucket_expiry_idx').on(table.bucket, table.expiresAt),
    index('rate_limit_expiry_idx').on(table.expiresAt),
  ],
);

export interface OfficialInnings {
  team: string;
  number: number;
  runs: number;
  wickets: number;
  overs: number;
}

export interface OfficialScoreSnapshot {
  innings: OfficialInnings[];
  capturedAt: string;
}

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: varchar('name', { length: 80 }).notNull(),
  role: userRoleEnum('role').notNull().default('fan'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const matches = pgTable(
  'matches',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    title: varchar('title', { length: 120 }).notNull(),
    venue: varchar('venue', { length: 120 }).notNull(),
    homeTeam: varchar('home_team', { length: 80 }).notNull(),
    awayTeam: varchar('away_team', { length: 80 }).notNull(),
    oversPerInnings: integer('overs_per_innings').notNull().default(20),
    status: matchStatusEnum('status').notNull().default('upcoming'),
    currentInnings: integer('current_innings').notNull().default(1),
    source: matchSourceEnum('source').notNull().default('club'),
    competition: varchar('competition', { length: 120 }).notNull().default(''),
    statusLabel: varchar('status_label', { length: 80 }).notNull().default(''),
    isDemo: boolean('is_demo').notNull().default(false),
    officialScore: jsonb('official_score').$type<OfficialScoreSnapshot | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('matches_overs_per_innings_positive', sql`${table.oversPerInnings} > 0`)],
);

export const balls = pgTable(
  'balls',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    matchId: varchar('match_id', { length: 64 })
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    cycle: integer('cycle').notNull().default(1),
    innings: integer('innings').notNull(),
    over: integer('over').notNull(),
    ballInOver: integer('ball_in_over').notNull(),
    batter: varchar('batter', { length: 80 }).notNull(),
    bowler: varchar('bowler', { length: 80 }).notNull(),
    runsOffBat: integer('runs_off_bat').notNull().default(0),
    extraRuns: integer('extra_runs').notNull().default(0),
    isLegal: boolean('is_legal').notNull().default(true),
    isWicket: boolean('is_wicket').notNull().default(false),
    dismissedBatter: varchar('dismissed_batter', { length: 80 }),
    dismissalType: varchar('dismissal_type', { length: 32 }),
    commentary: text('commentary'),
    providerBallId: integer('provider_ball_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('balls_match_id_seq_unique').on(table.matchId, table.seq),
    unique('balls_match_provider_ball_unique').on(table.matchId, table.providerBallId),
    index('balls_match_cycle_innings_over_idx').on(
      table.matchId,
      table.cycle,
      table.innings,
      table.over,
    ),
    index('balls_match_cycle_innings_batter_idx').on(
      table.matchId,
      table.cycle,
      table.innings,
      table.batter,
    ),
    check('balls_seq_positive', sql`${table.seq} > 0`),
    check('balls_cycle_positive', sql`${table.cycle} > 0`),
    check('balls_innings_positive', sql`${table.innings} > 0`),
    check('balls_over_non_negative', sql`${table.over} >= 0`),
    check('balls_ball_in_over_positive', sql`${table.ballInOver} >= 1`),
    check('balls_runs_off_bat_non_negative', sql`${table.runsOffBat} >= 0`),
    check('balls_extra_runs_non_negative', sql`${table.extraRuns} >= 0`),
  ],
);

export const predictions = pgTable(
  'predictions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    matchId: varchar('match_id', { length: 64 })
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade' }),
    cycle: integer('cycle').notNull().default(1),
    innings: integer('innings').notNull(),
    over: integer('over').notNull(),
    bucket: predictionBucketEnum('bucket').notNull(),
    points: integer('points'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('predictions_user_match_cycle_innings_over_unique').on(
      table.userId,
      table.matchId,
      table.cycle,
      table.innings,
      table.over,
    ),
    index('predictions_match_cycle_innings_over_idx').on(
      table.matchId,
      table.cycle,
      table.innings,
      table.over,
    ),
    check('predictions_cycle_positive', sql`${table.cycle} > 0`),
    check('predictions_innings_positive', sql`${table.innings} > 0`),
    check('predictions_over_non_negative', sql`${table.over} >= 0`),
  ],
);

export const overSettlements = pgTable(
  'over_settlements',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    matchId: varchar('match_id', { length: 64 })
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade' }),
    cycle: integer('cycle').notNull(),
    innings: integer('innings').notNull(),
    over: integer('over').notNull(),
    runs: integer('runs').notNull(),
    bucket: predictionBucketEnum('bucket').notNull(),
    settledAt: timestamp('settled_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('over_settlements_match_cycle_innings_over_unique').on(
      table.matchId,
      table.cycle,
      table.innings,
      table.over,
    ),
    check('over_settlements_cycle_positive', sql`${table.cycle} > 0`),
    check('over_settlements_innings_positive', sql`${table.innings} > 0`),
    check('over_settlements_over_non_negative', sql`${table.over} >= 0`),
    check('over_settlements_runs_non_negative', sql`${table.runs} >= 0`),
  ],
);

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    matchId: varchar('match_id', { length: 64 })
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    text: varchar('text', { length: 500 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('chat_messages_match_created_at_idx').on(table.matchId, table.createdAt.desc()),
  ],
);
