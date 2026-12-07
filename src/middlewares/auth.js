/**
 * Auth aligned with Giga_Backend:
 * - Authorization: Bearer <JWT> (same JWT_SECRET as Node)
 * - or INTERNALAPIKEY header (server-to-server)
 */
import jwt from 'jsonwebtoken';
import crypto from 'crypto';

export const INTERNAL_SERVICE_ROLE = 'INTERNAL_SERVICE';

function userFromJwt(token) {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    const err = new Error('JWT_SECRET not configured');
    err.status = 500;
    err.code = 'JWT_SECRET_MISSING';
    throw err;
  }
  if (!token || !String(token).trim()) {
    const err = new Error('Access token required');
    err.status = 401;
    err.code = 'TOKEN_MISSING';
    throw err;
  }

  try {
    const decoded = jwt.verify(String(token).trim(), jwtSecret, { algorithms: ['HS256'] });
    const userId = decoded.userId;
    const email = decoded.email;
    const role = decoded.role;
    if (!userId || !email || !role) {
      const err = new Error('Invalid token - missing user information');
      err.status = 401;
      err.code = 'INVALID_TOKEN';
      throw err;
    }
    return {
      userId,
      email,
      role,
      name: decoded.name || decoded.fullName || decoded.username || null,
    };
  } catch (error) {
    if (error.status) throw error;
    if (error.name === 'TokenExpiredError') {
      const err = new Error('Token expired');
      err.status = 401;
      err.code = 'TOKEN_EXPIRED';
      throw err;
    }
    const err = new Error('Invalid token');
    err.status = 401;
    err.code = 'INVALID_TOKEN';
    throw err;
  }
}

function internalKeyMatches(received) {
  const expected = (process.env.INTERNALAPIKEY || '').trim();
  const got = (received || '').trim();
  if (!expected || !got || expected.length !== got.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got));
  } catch {
    return false;
  }
}

/** Prefer JWT; fall back to INTERNALAPIKEY (Giga-style). */
export const authenticateJwtOrInternalApiKey = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || req.headers.Authorization;
    let bearer = null;
    if (authHeader && String(authHeader).toLowerCase().startsWith('bearer ')) {
      bearer = String(authHeader).slice(7).trim();
    }
    if (!bearer) {
      bearer =
        (req.headers['x-access-token'] || req.headers['x-jwt-token'] || '').toString().trim() ||
        null;
    }

    if (bearer) {
      req.user = userFromJwt(bearer);
      return next();
    }

    const internalKey = req.headers.internalapikey || req.headers.INTERNALAPIKEY;
    if (internalKeyMatches(internalKey)) {
      req.user = {
        userId: 0,
        email: 'internal-api@service',
        role: INTERNAL_SERVICE_ROLE,
        name: 'Internal Service',
      };
      return next();
    }

    return res.status(401).json({
      error: 'Authentication required: valid JWT (Authorization: Bearer) or INTERNALAPIKEY header',
      code: 'AUTH_REQUIRED',
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      error: error.message || 'Authentication failed',
      code: error.code || 'AUTH_ERROR',
    });
  }
};

export const authenticateToken = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || req.headers.Authorization;
    const token =
      authHeader && String(authHeader).toLowerCase().startsWith('bearer ')
        ? String(authHeader).slice(7).trim()
        : null;
    if (!token) {
      return res.status(401).json({ error: 'Access token required', code: 'TOKEN_MISSING' });
    }
    req.user = userFromJwt(token);
    return next();
  } catch (error) {
    return res.status(error.status || 500).json({
      error: error.message || 'Authentication failed',
      code: error.code || 'AUTH_ERROR',
    });
  }
};

/** JWT user must be SUPER_ADMIN (internal service key not enough for destructive ops). */
export const requireSuperAdmin = (req, res, next) => {
  const role = String(req.user?.role || '').trim();
  if (role !== 'SUPER_ADMIN') {
    return res.status(403).json({
      success: false,
      error: 'Super admin only',
      code: 'SUPER_ADMIN_REQUIRED',
    });
  }
  return next();
};
