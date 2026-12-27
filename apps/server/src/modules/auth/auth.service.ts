import { compare, hash } from 'bcryptjs';
import { eq } from 'drizzle-orm';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { db, type Database } from '../../db/client.js';
import { users } from '../../db/schema.js';
import { env } from '../../env.js';
import { isDisabledAccountEmail } from '../../legacy-fixtures.js';
import type { LoginInput, SignupInput } from './auth.schema.js';

export type UserRole = (typeof users.$inferSelect)['role'];

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

export interface AuthResult {
  token: string;
  user: AuthUser;
}

export type AuthErrorCode = 'EMAIL_TAKEN' | 'INVALID_CREDENTIALS' | 'UNAUTHORIZED' | 'FORBIDDEN';

export class AuthServiceError extends Error {
  readonly status: number;
  readonly code: AuthErrorCode;

  constructor(status: number, code: AuthErrorCode, message: string) {
    super(message);
    this.name = 'AuthServiceError';
    this.status = status;
    this.code = code;
  }
}

const publicUserSelection = {
  id: users.id,
  email: users.email,
  name: users.name,
  role: users.role,
} as const;

// A valid bcrypt hash used only to equalize the work done for unknown emails.
const DUMMY_PASSWORD_HASH = '$2b$10$q7XiLKfHzixWOoRStf1Ue.DpWFefxDHTM/3R.ysG.Stx72RXWawKu';

function findPostgresErrorCode(error: unknown): string | undefined {
  let current: unknown = error;

  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }

    if ('code' in current && typeof current.code === 'string') {
      return current.code;
    }

    if ('cause' in current) {
      current = current.cause;
    } else {
      return undefined;
    }
  }

  return undefined;
}

function signToken(userId: string): string {
  return jwt.sign({ sub: userId }, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  });
}

function verifyToken(token: string): string {
  let decoded: unknown;

  try {
    decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    throw new AuthServiceError(401, 'UNAUTHORIZED', 'Unauthorized');
  }

  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    !('sub' in decoded) ||
    typeof decoded.sub !== 'string' ||
    decoded.sub.length === 0
  ) {
    throw new AuthServiceError(401, 'UNAUTHORIZED', 'Unauthorized');
  }

  return decoded.sub;
}

export interface AuthService {
  signup(input: SignupInput): Promise<AuthResult>;
  login(input: LoginInput): Promise<AuthResult>;
  verifyToken(token: string): string;
  getPublicUserById(id: string): Promise<AuthUser | undefined>;
}

export function createAuthService(database: Database = db): AuthService {
  async function getPublicUserById(id: string): Promise<AuthUser | undefined> {
    const [user] = await database
      .select(publicUserSelection)
      .from(users)
      .where(eq(users.id, id))
      .limit(1);

    return user && isDisabledAccountEmail(user.email) ? undefined : user;
  }

  return {
    async signup(input: SignupInput): Promise<AuthResult> {
      if (isDisabledAccountEmail(input.email)) {
        throw new AuthServiceError(403, 'FORBIDDEN', 'Reserved email domain');
      }
      const passwordHash = await hash(input.password, env.BCRYPT_ROUNDS);

      let user: AuthUser | undefined;

      try {
        const [created] = await database
          .insert(users)
          .values({
            email: input.email,
            passwordHash,
            name: input.name,
            role: 'fan',
          })
          .returning(publicUserSelection);

        user = created;
      } catch (error) {
        if (findPostgresErrorCode(error) === '23505') {
          throw new AuthServiceError(409, 'EMAIL_TAKEN', 'Email already registered');
        }
        throw error;
      }

      if (!user) {
        throw new Error('Failed to create user');
      }

      return { token: signToken(user.id), user };
    },

    async login(input: LoginInput): Promise<AuthResult> {
      const [row] = await database
        .select({
          ...publicUserSelection,
          passwordHash: users.passwordHash,
        })
        .from(users)
        .where(eq(users.email, input.email))
        .limit(1);

      const passwordHash = row?.passwordHash ?? DUMMY_PASSWORD_HASH;
      const passwordMatches = await compare(input.password, passwordHash);

      if (!row || !passwordMatches || isDisabledAccountEmail(row.email)) {
        throw new AuthServiceError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const user: AuthUser = {
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
      };

      return { token: signToken(user.id), user };
    },

    verifyToken,

    getPublicUserById,
  };
}
