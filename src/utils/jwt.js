import jwt from 'jsonwebtoken';
import crypto from 'crypto';

const parseTimeToSeconds = (timeString) => {
  if (!timeString) return 15 * 60;
  const value = parseInt(timeString, 10);
  const unit = String(timeString).slice(-1).toLowerCase();
  switch (unit) {
    case 's':
      return value;
    case 'm':
      return value * 60;
    case 'h':
      return value * 60 * 60;
    case 'd':
      return value * 24 * 60 * 60;
    default:
      return Number.isFinite(value) ? value : 15 * 60;
  }
};

export const generateAccessToken = (payload) => {
  const expiresIn = parseTimeToSeconds(process.env.JWT_ACCESS_EXPIRES_IN || '15m');
  return jwt.sign(
    {
      userId: payload.userId,
      email: payload.email,
      role: payload.role,
      exp: Math.floor(Date.now() / 1000) + expiresIn,
      iat: Math.floor(Date.now() / 1000),
      jti: crypto.randomUUID(),
    },
    process.env.JWT_SECRET
  );
};

export const verifyToken = (token) => jwt.verify(token, process.env.JWT_SECRET);
