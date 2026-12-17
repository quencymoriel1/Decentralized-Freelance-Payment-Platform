/**
 * auth.ts
 *
 * JWT middleware. Tokens are issued by POST /api/users/auth after the client
 * signs a challenge with their Stellar private key (Freighter).
 *
 * The JWT payload carries { sub: stellarAddress, v: tokenVersion }.
 *
 * Sessions are tracked in the UserSession table for revocation support (issue #172).
 * When a user logs out or signs in again, their token version is incremented,
 * invalidating all tokens with a lower version number.
 */

import { RequestHandler } from "express";
import { jwtVerify } from "jose";
import { prisma } from "../db";
import { config } from "../config";
import { AppError } from "./errorHandler";

const secret = new TextEncoder().encode(config.JWT_SECRET);

export interface AuthLocals {
  stellarAddress: string;
}

/**
 * Shared session validation helper used by both verifyAuthToken and optionalAuth.
 *
 * Model: every login creates a UserSession row with tokenVersion 0; logout
 * increments the tokenVersion of all existing rows for the user. A token is
 * valid only if the user exists AND has at least one session row whose
 * tokenVersion is <= the token's version. We load the maximum tokenVersion
 * deterministically (explicit orderBy) so row order can never affect the
 * outcome, and we never authorize when the session set is empty.
 */
async function validateTokenPayload(payload: {
  sub?: unknown;
  v?: unknown;
}): Promise<string> {
  if (typeof payload.sub !== "string") {
    throw new AppError(401, "Invalid token payload");
  }

  const tokenVersion = typeof payload.v === "number" ? payload.v : 0;
  const user = await prisma.user.findUnique({
    where: { stellarAddress: payload.sub },
    select: {
      id: true,
      sessions: {
        select: { tokenVersion: true },
        orderBy: { tokenVersion: "desc" },
        take: 1,
      },
    },
  });

  if (!user) {
    throw new AppError(401, "User not found");
  }

  // Never authorize when the user exists but has no session rows
  // (e.g. after DELETE /api/users/me removed all sessions).
  if (user.sessions.length === 0) {
    throw new AppError(401, "Token has been revoked");
  }

  const latestSession = user.sessions[0];
  if (tokenVersion < latestSession.tokenVersion) {
    throw new AppError(401, "Token has been revoked");
  }

  return payload.sub;
}

export async function verifyAuthToken(token: string): Promise<string> {
  const { payload } = await jwtVerify(token, secret);
  return validateTokenPayload(payload);
}

export const requireAuth: RequestHandler = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return next(new AppError(401, "Missing authorization header"));
  }
  try {
    const token = header.slice(7);
    const sub = await verifyAuthToken(token);
    res.locals.stellarAddress = sub;
    next();
  } catch (err) {
    if (err instanceof AppError) {
      next(err);
    } else {
      next(new AppError(401, "Invalid or expired token"));
    }
  }
};

/**
 * Optional authentication middleware.
 * If a valid Bearer token is provided, sets res.locals.stellarAddress.
 * If no authorization header is provided or token is invalid/expired, continues as unauthenticated.
 */
export const optionalAuth: RequestHandler = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return next();
  }
  try {
    const token = header.slice(7);
    const { payload } = await jwtVerify(token, secret);
    const sub = await validateTokenPayload(payload);
    res.locals.stellarAddress = sub;
  } catch {
    // Treat invalid or expired token as unauthenticated caller for optional auth
  }
  next();
};

