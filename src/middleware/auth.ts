import type { NextFunction, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth } from '../lib/firebase-admin.ts';

export type TokenVerifier = (token: string) => Promise<DecodedIdToken>;

export interface AuthRequest extends Request {
  firebaseUser?: DecodedIdToken;
}

export function createRequireAuth(verifyToken: TokenVerifier = (t) => adminAuth.verifyIdToken(t)) {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'Unauthorized: Missing Firebase Bearer token',
        code: 'SESSION_UNAVAILABLE',
      });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({
        error: 'Unauthorized: Empty Firebase token',
        code: 'SESSION_UNAVAILABLE',
      });
      return;
    }

    try {
      req.firebaseUser = await verifyToken(token);
      next();
    } catch (error) {
      console.error('Error verifying Firebase ID token:', error);
      res.status(401).json({
        error: 'Unauthorized: Invalid or expired Firebase token',
        code: 'SESSION_EXPIRED',
      });
    }
  };
}

export const requireAuth = createRequireAuth();
