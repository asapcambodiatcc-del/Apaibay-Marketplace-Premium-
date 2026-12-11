import { Request, Response, NextFunction } from 'express';
import {
  db,
  doc,
  getDoc,
  firebaseConfig,
  getAdminAuth,
  evaluateAdminCredentialState,
  isAdminCredentialsConfigured,
  hasTestAdminAuthVerifierOverride,
  runWithRequestUserAuth,
  PersistenceError,
} from '../repositories/serverFirestore';
import { AuthenticatedUser, UserRole, CanonicalRole, AdminPermission, BOOTSTRAP_ADMIN_EMAIL, hasPermission, normalizeRole } from './roles';
import { telemetryService } from '../monitoring/telemetryService';

// Extend Express Request interface
declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export type TokenValidationFailureCode =
  | 'MISSING_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_REVOKED'
  | 'INVALID_TOKEN'
  | 'AUTH_SERVICE_UNAVAILABLE';

export type TokenValidationDetailedResult =
  | {
      valid: true;
      uid: string;
      email?: string;
      emailVerified: boolean;
    }
  | {
      valid: false;
      code: TokenValidationFailureCode;
      message: string;
      retryWithRefresh: boolean;
    };

export function extractBearerToken(authHeader?: string | string[]): { present: boolean; token: string } {
  if (typeof authHeader !== 'string') {
    return { present: false, token: '' };
  }
  const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return { present: false, token: '' };
  }
  const token = match[1].trim();
  return { present: true, token };
}

/**
 * Cryptographically verifies a Firebase ID token using Firebase Admin Auth SDK
 * and returns granular failure codes so clients can refresh expired tokens safely
 * while immediately rejecting revoked, forged, or cross-project tokens.
 */
export async function validateFirebaseIdTokenDetailed(
  token: string
): Promise<TokenValidationDetailedResult> {
  if (!token || typeof token !== 'string') {
    return {
      valid: false,
      code: 'MISSING_TOKEN',
      message: 'Authentication token is missing.',
      retryWithRefresh: true,
    };
  }

  // 1. Structural JWT validation
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return {
      valid: false,
      code: 'INVALID_TOKEN',
      message: 'Malformed authentication token.',
      retryWithRefresh: false,
    };
  }

  let header: any;
  let payload: any;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return {
      valid: false,
      code: 'INVALID_TOKEN',
      message: 'Unparseable authentication token.',
      retryWithRefresh: false,
    };
  }

  // Reject unsigned ("alg: none") or symmetric HMAC tokens immediately
  if (!header || typeof header.alg !== 'string' || header.alg.toUpperCase() !== 'RS256') {
    return {
      valid: false,
      code: 'INVALID_TOKEN',
      message: 'Unsupported token signature algorithm.',
      retryWithRefresh: false,
    };
  }

  // 2. Project & audience binding check before signature verification
  const expectedIssuer = `https://securetoken.google.com/${firebaseConfig.projectId}`;
  if (!payload || payload.iss !== expectedIssuer || payload.aud !== firebaseConfig.projectId) {
    return {
      valid: false,
      code: 'INVALID_TOKEN',
      message: 'Token issuer or audience does not match active Firebase project.',
      retryWithRefresh: false,
    };
  }

  const tokenUid = payload.sub || payload.user_id;
  if (!tokenUid || typeof tokenUid !== 'string') {
    return {
      valid: false,
      code: 'INVALID_TOKEN',
      message: 'Authentication token is missing subject identity.',
      retryWithRefresh: false,
    };
  }

  // 3. Distinguish expiration before signature check so expired tokens return TOKEN_EXPIRED
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number') {
    return {
      valid: false,
      code: 'INVALID_TOKEN',
      message: 'Authentication token is missing expiration claim.',
      retryWithRefresh: false,
    };
  }
  if (payload.exp < now) {
    return {
      valid: false,
      code: 'TOKEN_EXPIRED',
      message: 'Firebase ID token has expired. Refresh authentication and retry.',
      retryWithRefresh: true,
    };
  }

  // 4. Fail closed cleanly if Admin SDK credentials are malformed or unconfigured in production
  const usingTestVerifier = hasTestAdminAuthVerifierOverride();
  const credEval = evaluateAdminCredentialState();
  if (
    !usingTestVerifier &&
    (credEval.state === 'malformed' ||
      (process.env.NODE_ENV === 'production' && !isAdminCredentialsConfigured()))
  ) {
    telemetryService.emitLog('error', 'firebase_admin_auth_not_ready', {
      projectId: firebaseConfig.projectId,
      credentialState: credEval.state,
      credentialSource: credEval.source,
    });
    return {
      valid: false,
      code: 'AUTH_SERVICE_UNAVAILABLE',
      message: 'Authentication verification service is temporarily unavailable due to server configuration. Please retry shortly.',
      retryWithRefresh: false,
    };
  }

  // 5. Cryptographic verification & revocation check via Firebase Admin Auth SDK
  // NEVER fall back to trusting unverified JWT claims on error.
  try {
    let decoded: any;
    const skipRevocationLookupInPreview =
      !usingTestVerifier &&
      process.env.NODE_ENV !== 'production' &&
      credEval.state === 'missing';

    if (skipRevocationLookupInPreview) {
      // Uncredentialed dev/preview cannot call Firebase Auth Admin IAM (getUser);
      // still cryptographically verify Google RS256 signature & token claims.
      decoded = await getAdminAuth().verifyIdToken(token, false);
    } else {
      try {
        decoded = await getAdminAuth().verifyIdToken(token, true);
      } catch (primaryErr: any) {
        const primaryCode = String(primaryErr?.code || '');
        const primaryMsg = String(primaryErr?.message || '').toLowerCase();
        const isTokenRejected =
          primaryCode === 'auth/id-token-revoked' ||
          primaryCode === 'auth/user-disabled' ||
          primaryCode === 'auth/id-token-expired' ||
          primaryCode === 'auth/argument-error' ||
          primaryMsg.includes('has been revoked') ||
          primaryMsg.includes('expired') ||
          primaryMsg.includes('signature');

        const isRevocationIamUnavailable =
          !isTokenRejected &&
          process.env.NODE_ENV !== 'production' &&
          credEval.state === 'missing' &&
          (primaryCode === 'app/no-app' ||
            primaryCode === 'app/invalid-credential' ||
            primaryCode === 'auth/invalid-credential' ||
            primaryCode === 'auth/insufficient-permission' ||
            primaryCode === 'auth/project-not-found' ||
            primaryCode === 'auth/internal-error' ||
            primaryMsg.includes('credential') ||
            primaryMsg.includes('default credentials') ||
            primaryMsg.includes('service account') ||
            primaryMsg.includes('identitytoolkit') ||
            primaryMsg.includes('access token') ||
            primaryMsg.includes('metadata') ||
            primaryMsg.includes('permission'));

        if (!isRevocationIamUnavailable) {
          throw primaryErr;
        }

        // Revocation lookup requires Firebase Auth IAM; still cryptographically verify RS256 signature & claims without IAM.
        decoded = await getAdminAuth().verifyIdToken(token, false);
      }
    }
    if (!decoded || !decoded.uid || decoded.uid !== tokenUid) {
      return {
        valid: false,
        code: 'INVALID_TOKEN',
        message: 'Decoded token identity mismatch.',
        retryWithRefresh: false,
      };
    }

    if ((decoded.aud && decoded.aud !== firebaseConfig.projectId) || (decoded.iss && decoded.iss !== expectedIssuer)) {
      return {
        valid: false,
        code: 'INVALID_TOKEN',
        message: 'Decoded token project mismatch.',
        retryWithRefresh: false,
      };
    }

    return {
      valid: true,
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: decoded.email_verified === true,
    };
  } catch (err: any) {
    const errCode = String(err?.code || '');
    const errMsg = String(err?.message || '').toLowerCase();

    telemetryService.emitLog('warn', 'firebase_token_verification_failed', {
      projectId: firebaseConfig.projectId,
      sdkErrorCode: errCode || 'unknown',
      credentialState: credEval.state,
      credentialSource: credEval.source,
    });

    if (errCode === 'auth/id-token-expired' || errMsg.includes('firebase id token has expired')) {
      return {
        valid: false,
        code: 'TOKEN_EXPIRED',
        message: 'Firebase ID token has expired. Please refresh your session.',
        retryWithRefresh: true,
      };
    }

    if (errCode === 'auth/id-token-revoked' || errCode === 'auth/user-disabled' || errMsg.includes('has been revoked')) {
      return {
        valid: false,
        code: 'TOKEN_REVOKED',
        message: 'Your session has been revoked or disabled. Please sign in again.',
        retryWithRefresh: false,
      };
    }

    if (
      errCode === 'app/no-app' ||
      errCode === 'app/invalid-credential' ||
      errCode === 'auth/invalid-credential' ||
      errCode === 'auth/insufficient-permission' ||
      errCode === 'auth/project-not-found' ||
      errCode === 'auth/internal-error' ||
      errMsg.includes('credential') ||
      errMsg.includes('default credentials') ||
      errMsg.includes('service account') ||
      errMsg.includes('identitytoolkit') ||
      errMsg.includes('access token') ||
      errMsg.includes('metadata') ||
      errMsg.includes('permission') ||
      errMsg.includes('fetch failed') ||
      errMsg.includes('network') ||
      errMsg.includes('timeout') ||
      errMsg.includes('econn') ||
      errMsg.includes('enotfound')
    ) {
      return {
        valid: false,
        code: 'AUTH_SERVICE_UNAVAILABLE',
        message: 'Authentication verification service temporarily unavailable. Please retry shortly.',
        retryWithRefresh: false,
      };
    }

    return {
      valid: false,
      code: 'INVALID_TOKEN',
      message: 'The provided Firebase ID token is invalid or forged.',
      retryWithRefresh: false,
    };
  }
}

/**
 * Cryptographically verifies a Firebase ID token using Firebase Admin Auth SDK.
 * Fails closed (returns null) on forged signatures, unsigned JWTs, revoked tokens,
 * wrong issuer/audience, expired tokens, or verification errors.
 */
export async function validateFirebaseIdToken(
  token: string
): Promise<{ uid: string; email?: string; emailVerified: boolean } | null> {
  const result = await validateFirebaseIdTokenDetailed(token);
  if (!result.valid) {
    return null;
  }
  return {
    uid: result.uid,
    email: result.email,
    emailVerified: result.emailVerified,
  };
}

/**
 * Resolves user roles server-side from Firestore authority.
 */
export async function resolveUserRoles(uid: string, email?: string, emailVerified?: boolean): Promise<{
  role: UserRole;
  canonicalRole?: CanonicalRole;
  isAdmin: boolean;
  isSuperAdmin?: boolean;
  isFinanceManager?: boolean;
  isSupportStaff?: boolean;
  isSeller: boolean;
  isCustomer?: boolean;
  sellerId?: string;
  accountStatus?: 'active' | 'suspended' | 'pending';
}> {
  // Check account suspension first in /users/{uid}
  const userSnap = await getDoc(doc(db, 'users', uid));
  const userData = userSnap.exists() ? userSnap.data() : null;
  const rawStatus = typeof userData?.status === 'string' ? userData.status.toLowerCase().trim() : 'active';
  const accountStatus: 'active' | 'suspended' | 'pending' =
    rawStatus === 'suspended' ? 'suspended' : rawStatus === 'pending' ? 'pending' : 'active';

  if (accountStatus === 'suspended') {
    return {
      role: 'customer',
      canonicalRole: 'CUSTOMER',
      isAdmin: false,
      isSuperAdmin: false,
      isFinanceManager: false,
      isSupportStaff: false,
      isSeller: false,
      isCustomer: false,
      accountStatus: 'suspended',
    };
  }

  // Check Admin authority: Firestore database document in /admins/{uid} takes precedence
  let adminDocData: any = null;

  const adminSnap = await getDoc(doc(db, 'admins', uid));
  if (adminSnap.exists()) {
    adminDocData = adminSnap.data();
  }

  // 1. Authoritative database record in /admins/{uid} (STRICTLY requires verified email)
  if (adminDocData && emailVerified === true) {
    const assignedRole = normalizeRole(adminDocData.role || 'ADMIN');
    const isSuper = assignedRole === 'SUPER_ADMIN';
    const isFin = assignedRole === 'FINANCE_MANAGER' || isSuper;
    const isSupp = assignedRole === 'SUPPORT_STAFF' || assignedRole === 'ADMIN' || isSuper;
    const isAdm = true; // Any administrative user has isAdmin: true for baseline route access (specific actions gated by hasPermission)

    return {
      role: isSuper ? 'SUPER_ADMIN' : 'admin',
      canonicalRole: assignedRole,
      isAdmin: isAdm,
      isSuperAdmin: isSuper,
      isFinanceManager: isFin,
      isSupportStaff: isSupp,
      isSeller: false,
      isCustomer: false,
      accountStatus,
    };
  }

  // 2. Verified root Super Admin bootstrap identity
  const isBootstrapEmail = Boolean(email && email.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase());
  // CRITICAL SECURITY GATE: Bootstrap admin MUST have emailVerified === true
  const isVerifiedBootstrap = isBootstrapEmail && emailVerified === true;

  if (isVerifiedBootstrap) {
    return {
      role: 'admin',
      canonicalRole: 'SUPER_ADMIN',
      isAdmin: true,
      isSuperAdmin: true,
      isFinanceManager: true,
      isSupportStaff: true,
      isSeller: false,
      isCustomer: false,
      accountStatus,
    };
  }

  // Check Seller authority: /sellers/{sellerId} where ownerUid == uid
  const sellerSnap = await getDoc(doc(db, 'sellers', uid));
  if (sellerSnap.exists()) {
    return {
      role: 'seller',
      canonicalRole: 'SELLER',
      isAdmin: false,
      isSeller: true,
      isCustomer: false,
      sellerId: uid,
      accountStatus,
    };
  }

  // Default customer role
  return {
    role: 'customer',
    canonicalRole: 'CUSTOMER',
    isAdmin: false,
    isSeller: false,
    isCustomer: true,
    accountStatus,
  };
}

/**
 * Express Middleware: requirePermission
 * Validates that authenticated user holds the required specific admin permission.
 */
export function requirePermission(permission: AdminPermission) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user || !hasPermission(req.user, permission)) {
      telemetryService.recordAuthFailure('FORBIDDEN', req.originalUrl || req.path || '/', {
        permission,
      });
      res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN_PERMISSION',
          message: `Administrative clearance required: '${permission}'.`,
        },
      });
      return;
    }
    next();
  };
}

/**
 * Express Middleware: verifyFirebaseUser
 * Mandates valid, unexpired Firebase authentication.
 */
export async function verifyFirebaseUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  const endpointPath = req.originalUrl || req.path || '/';

  // Support test authorization header for automated tests only
  if (process.env.NODE_ENV === 'test' && req.headers['x-test-user']) {
    try {
      const testUser = JSON.parse(req.headers['x-test-user'] as string);
      req.user = testUser;
      return next();
    } catch {
      // ignore
    }
  }

  const bearer = extractBearerToken(authHeader);

  if (!bearer.present) {
    telemetryService.recordAuthFailure('MISSING_TOKEN', endpointPath);
    res.status(401).json({
      success: false,
      error: {
        code: 'MISSING_TOKEN',
        message: 'Authentication required. Please sign in and retry.',
        retryWithRefresh: false,
      },
    });
    return;
  }

  const token = bearer.token;
  if (!token) {
    telemetryService.recordAuthFailure('MISSING_TOKEN', endpointPath);
    res.status(401).json({
      success: false,
      error: {
        code: 'MISSING_TOKEN',
        message: 'Empty Firebase ID token. Please sign in and retry.',
        retryWithRefresh: true,
      },
    });
    return;
  }

  try {
    const validated = await validateFirebaseIdTokenDetailed(token);
    if (!validated.valid && 'code' in validated) {
      telemetryService.recordAuthFailure(validated.code, endpointPath);
      const statusCode = validated.code === 'AUTH_SERVICE_UNAVAILABLE' ? 503 : 401;
      res.status(statusCode).json({
        success: false,
        error: {
          code: validated.code,
          message: validated.message,
          retryWithRefresh: validated.retryWithRefresh,
        },
      });
      return;
    }
    if (!('uid' in validated)) {
      return;
    }

    const resolved = await runWithRequestUserAuth(
      { uid: validated.uid, token },
      () => resolveUserRoles(validated.uid, validated.email, validated.emailVerified)
    );

    if (resolved.accountStatus === 'suspended') {
      telemetryService.recordAuthFailure('ACCOUNT_SUSPENDED', endpointPath, { uid: validated.uid });
      res.status(403).json({
        success: false,
        error: {
          code: 'ACCOUNT_SUSPENDED',
          message: 'Your account has been suspended. Please contact marketplace support.',
          retryWithRefresh: false,
        },
      });
      return;
    }

    req.user = {
      uid: validated.uid,
      email: validated.email,
      emailVerified: validated.emailVerified,
      ...resolved,
    };

    runWithRequestUserAuth({ uid: validated.uid, token }, () => {
      next();
    });
  } catch (err: any) {
    const isClientPersistenceErr =
      err instanceof PersistenceError && err.statusCode >= 400 && err.statusCode < 500;
    const errStatus = isClientPersistenceErr ? err.statusCode : 503;
    const errCode = isClientPersistenceErr
      ? errStatus === 401
        ? 'INVALID_TOKEN'
        : errStatus === 403
        ? 'FORBIDDEN'
        : err.code || 'ACCOUNT_VERIFICATION_FAILED'
      : 'AUTH_SERVICE_UNAVAILABLE';
    telemetryService.recordAuthFailure(errStatus === 503 ? 'AUTH_SERVICE_UNAVAILABLE' : 'FORBIDDEN', endpointPath);
    telemetryService.recordError('verify_firebase_user_exception', err, { path: endpointPath });
    res.status(errStatus).json({
      success: false,
      error: {
        code: errCode,
        message:
          errStatus === 503
            ? 'Authentication verification encountered a transient error. Please retry.'
            : err?.message || 'Unable to verify account permissions.',
        retryWithRefresh: false,
      },
    });
  }
}

/**
 * Optional authentication middleware for public endpoints (like price quote)
 */
export async function optionalFirebaseUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;

  if (process.env.NODE_ENV === 'test' && req.headers['x-test-user']) {
    try {
      req.user = JSON.parse(req.headers['x-test-user'] as string);
      return next();
    } catch {
      // ignore
    }
  }

  const bearer = extractBearerToken(authHeader);
  if (bearer.present && bearer.token) {
    try {
      const validated = await validateFirebaseIdToken(bearer.token);
      if (validated) {
        const resolved = await runWithRequestUserAuth(
          { uid: validated.uid, token: bearer.token },
          () => resolveUserRoles(validated.uid, validated.email, validated.emailVerified)
        );
        if (resolved.accountStatus !== 'suspended') {
          req.user = {
            uid: validated.uid,
            email: validated.email,
            emailVerified: validated.emailVerified,
            ...resolved,
          };
          runWithRequestUserAuth({ uid: validated.uid, token: bearer.token }, () => {
            next();
          });
          return;
        }
      }
    } catch {
      // Continue unauthenticated
    }
  }
  next();
}
