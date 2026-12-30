export interface User {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'fan';
}
export interface Session {
  token: string;
  user: User;
}
export interface Match {
  id: string;
  title: string;
  venue: string;
  homeTeam: string;
  awayTeam: string;
  oversPerInnings: number;
  status: 'upcoming' | 'live' | 'completed';
  currentInnings: number;
  source: 'club' | 'provider';
  competition: string;
  statusLabel: string;
  isDemo?: true;
}
export interface Score {
  innings: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
}
export interface Innings extends Score {
  batting: {
    batter: string;
    runs: number;
    ballsFaced: number;
    fours: number;
    sixes: number;
    dismissed: boolean;
    dismissalType: string | null;
  }[];
  bowling: {
    bowler: string;
    legalBalls: number;
    overs: string;
    runsConceded: number;
    wickets: number;
  }[];
}
export interface Snapshot {
  match: Match;
  cycle: number;
  score: Score;
}
export interface Card {
  match: Match;
  cycle: number;
  innings: Innings[];
}
interface Delivery {
  seq: number;
  cycle: number;
  innings: number;
  over: number;
  ballInOver: number;
  createdAt: string;
}
export interface Ball extends Delivery {
  batter: string;
  bowler: string;
  runsOffBat: number;
  extraRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  dismissedBatter: string | null;
  dismissalType: string | null;
  commentary: string | null;
}
export type Provenance =
  | { source: 'ai'; provider: 'openai-compatible'; model: string }
  | { source: 'provider'; provider: 'cricbuzz'; model: null }
  | { source: 'fallback'; provider: 'deterministic'; model: null };
export interface Commentary extends Delivery {
  matchId: string;
  text: string;
  provenance: Provenance;
}
export interface Answer {
  matchId: string;
  answer: string;
  provenance: Provenance;
}
export interface ChatMessage {
  id: string;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}
export type Bucket = '0-5' | '6-10' | '11+';
export interface Prediction {
  id: string;
  matchId: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: Bucket;
  points: number | null;
  createdAt: string;
}
export interface Leader {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
  correct: number;
}
export type Frame =
  | { type: 'ball'; ball: Ball }
  | { type: 'commentary'; commentary: Commentary }
  | { type: 'ready'; matchId: string; lastSeq: number }
  | { type: 'pong' }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'error'; code: string; message: string };
