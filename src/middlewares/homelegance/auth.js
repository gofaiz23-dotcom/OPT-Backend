/**
 * Homelegance route auth — same JWT / INTERNALAPIKEY pattern as Giga_Backend.
 */
export {
  authenticateJwtOrInternalApiKey,
  authenticateToken,
  INTERNAL_SERVICE_ROLE,
} from '../auth.js';
