import crypto from 'crypto';
import { logger } from './logger.js';
import dotenv from 'dotenv';
dotenv.config();

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function authenticateAdmin(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader) {
    logger.warn(`Unauthorized admin access attempt from ${req.ip}`);
    return res.status(401).json({ error: 'Unauthorized: Admin credentials required' });
  }

  const adminUsername = process.env.ADMIN_USERNAME;
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (authHeader.startsWith('Basic ') && adminUsername && adminPassword) {
    const base64Credentials = authHeader.slice(6).trim();
    const credentials = Buffer.from(base64Credentials, 'base64').toString('utf8');
    const separatorIndex = credentials.indexOf(':');
    if (separatorIndex !== -1) {
      const username = credentials.slice(0, separatorIndex);
      const password = credentials.slice(separatorIndex + 1);
      const userMatches = timingSafeMatch(username, adminUsername);
      const passMatches = timingSafeMatch(password, adminPassword);

      if (userMatches && passMatches) {
        req.isAdmin = true;
        return next();
      }
    }
  }

  logger.warn(`Invalid admin credentials used from ${req.ip}`);
  res.status(403).json({ error: 'Forbidden: Invalid Admin Credentials' });
}
