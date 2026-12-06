/**
 * PRODUCTION RELIABILITY & MULTI-USER AUTHENTICATION HARDENING TEST SUITE
 * Validates:
 * 1. Firebase project parity & granular token verification (expired/revoked/invalid/missing/unavailable)
 * 2. Frontend authenticatedFetchCore auto-refresh, revocation SessionExpiredError, timeout, & safe retry
 * 3. High-concurrency multi-user isolation, atomic stock contention, idempotent orders, payments, & seller apps
 * 4. Per-user rate limiting without NAT collision across concurrent users
 * 5. Monitoring/telemetry accuracy and strict PII/secret redaction guarantees
 */

import http from 'http';
import express from 'express';
import {
  db,
  doc,
  setDoc,
  getDoc,
  clearServerFirestoreTestStore,
  firebaseConfig,
  runTransactionWithRetry,
  __setTestAdminAuthVerifier,
  __resetAllTestHooks,
} from '../server/repositories/serverFirestore';
import { parseServiceAccountCredentialJson } from '../server/config/firebaseEnvironment';
import { validateFirebaseIdTokenDetailed, extractBearerToken } from '../server/auth/verifyFirebaseUser';
import { createRateLimiter, resetRateLimiterBucketsForTesting } from '../server/auth/rateLimiter';
import { OrderService } from '../server/commerce/orderService';
import { PaymentService } from '../server/payment/paymentService';
import { SellerLedgerService } from '../server/commerce/sellerLedgerService';
import { SystemHealthService } from '../server/admin/systemHealthService';
import { telemetryService, scrubString, sanitizeTelemetryData } from '../server/monitoring/telemetryService';
import { AuthenticatedUser } from '../server/auth/roles';
import { executeAuthenticatedFetch, isSessionExpiredError } from '../src/services/authenticatedFetchCore';
import { resolveClientFirebaseConfig } from '../src/services/firebase/envConfig';
import { WebhookService } from '../server/payment/webhookService';
import { CryptoPaymentProvider } from '../server/payment/providers/cryptoProvider';
import baseFirebaseConfig from '../firebase-applet-config.json';
import { appPromise } from '../server';

let passCount = 0;
let failCount = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passCount++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    failCount++;
  }
}

function makeFakeJwt(headerObj: Record<string, any>, payloadObj: Record<string, any>, sig = 'fake_signature_bytes'): string {
  const h = Buffer.from(JSON.stringify(headerObj)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function makeTestUserHeader(user: AuthenticatedUser): string {
  return JSON.stringify(user);
}

async function runTests() {
  console.log('=============================================================================');
  console.log('🛡️ APAIBAY PRODUCTION RELIABILITY & MULTI-USER AUTH HARDENING TEST SUITE');
  console.log('=============================================================================');

  clearServerFirestoreTestStore();
  SellerLedgerService.clearMemoryLedgerForTesting();
  resetRateLimiterBucketsForTesting();
  telemetryService.reset();

  // Boot local Express server from appPromise on ephemeral port
  const app = await appPromise;
  const server: http.Server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // -------------------------------------------------------------------------
    // 1. FIREBASE PROJECT CONSISTENCY & GRANULAR TOKEN VALIDATION
    // -------------------------------------------------------------------------
    console.log('\n[1/7] Firebase Project Parity & Token Validation States...');
    const clientCfg = resolveClientFirebaseConfig({}, baseFirebaseConfig);
    assert(
      clientCfg.projectId === firebaseConfig.projectId &&
        clientCfg.firestoreDatabaseId === firebaseConfig.firestoreDatabaseId,
      `Frontend and backend bind to identical Firebase project (${firebaseConfig.projectId}) and named DB`
    );

    const missingRes = await validateFirebaseIdTokenDetailed('');
    assert(!missingRes.valid && 'code' in missingRes && missingRes.code === 'MISSING_TOKEN', 'Empty token rejected with MISSING_TOKEN');

    const malformedRes = await validateFirebaseIdTokenDetailed('not-a-jwt');
    assert(
      !malformedRes.valid && 'code' in malformedRes && malformedRes.code === 'INVALID_TOKEN' && !malformedRes.retryWithRefresh,
      'Malformed token rejected with INVALID_TOKEN (no refresh loop)'
    );

    const algNoneJwt = makeFakeJwt(
      { alg: 'none', typ: 'JWT' },
      {
        iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
        aud: firebaseConfig.projectId,
        sub: 'user_alg_none',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }
    );
    const algNoneRes = await validateFirebaseIdTokenDetailed(algNoneJwt);
    assert(!algNoneRes.valid && 'code' in algNoneRes && algNoneRes.code === 'INVALID_TOKEN', 'Unsigned alg:none token rejected immediately');

    const wrongProjectJwt = makeFakeJwt(
      { alg: 'RS256', typ: 'JWT' },
      {
        iss: 'https://securetoken.google.com/foreign-project-123',
        aud: 'foreign-project-123',
        sub: 'attacker_uid',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }
    );
    const wrongProjRes = await validateFirebaseIdTokenDetailed(wrongProjectJwt);
    assert(!wrongProjRes.valid && 'code' in wrongProjRes && wrongProjRes.code === 'INVALID_TOKEN', 'Cross-project JWT rejected with INVALID_TOKEN');

    const expiredJwt = makeFakeJwt(
      { alg: 'RS256', typ: 'JWT' },
      {
        iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
        aud: firebaseConfig.projectId,
        sub: 'user_expired',
        exp: Math.floor(Date.now() / 1000) - 60,
      }
    );
    const expiredRes = await validateFirebaseIdTokenDetailed(expiredJwt);
    assert(
      !expiredRes.valid && 'code' in expiredRes && expiredRes.code === 'TOKEN_EXPIRED' && expiredRes.retryWithRefresh === true,
      'Expired JWT returns TOKEN_EXPIRED with retryWithRefresh=true'
    );

    const forgedValidShapeJwt = makeFakeJwt(
      { alg: 'RS256', typ: 'JWT', kid: 'nonexistent-kid' },
      {
        iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
        aud: firebaseConfig.projectId,
        sub: 'forged_uid',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }
    );
    const forgedRes = await validateFirebaseIdTokenDetailed(forgedValidShapeJwt);
    assert(
      !forgedRes.valid && 'code' in forgedRes && (forgedRes.code === 'INVALID_TOKEN' || forgedRes.code === 'AUTH_SERVICE_UNAVAILABLE'),
      `Forged RS256 token fails closed (${'code' in forgedRes ? forgedRes.code : 'unexpected'})`
    );

    // HTTP-level check for unauthenticated & malformed Bearer requests
    const unauthHttp = await fetch(`${baseUrl}/api/commerce/sellers/me`);
    const unauthJson = await unauthHttp.json();
    assert(unauthHttp.status === 401 && unauthJson.error?.code === 'MISSING_TOKEN', 'Unauthenticated API call returns 401 MISSING_TOKEN');

    const expiredHttp = await fetch(`${baseUrl}/api/commerce/sellers/me`, {
      headers: { Authorization: `Bearer ${expiredJwt}` },
    });
    const expiredJson = await expiredHttp.json();
    assert(
      expiredHttp.status === 401 && expiredJson.error?.code === 'TOKEN_EXPIRED' && expiredJson.error?.retryWithRefresh === true,
      'Expired Bearer token returns HTTP 401 TOKEN_EXPIRED with retryWithRefresh=true'
    );

    // Bearer extraction & service-account credential parsing/malformed handling
    assert(
      extractBearerToken('bearer my_tok_123').token === 'my_tok_123' &&
        extractBearerToken('Bearer my_tok_123').present === true &&
        extractBearerToken('Basic abc').present === false,
      'extractBearerToken parses Bearer scheme case-insensitively and rejects non-Bearer schemes'
    );

    const syntheticSa = {
      type: 'service_account',
      project_id: firebaseConfig.projectId,
      private_key: '-----BEGIN PRIVATE KEY-----\\nMIIFAKEKEYDATA\\n-----END PRIVATE KEY-----\\n',
      client_email: 'firebase-adminsdk@apaibay-marketplace-premium.iam.gserviceaccount.com',
    };
    const quotedSa = `"${JSON.stringify(syntheticSa)}"`;
    const doubleStringifiedSa = JSON.stringify(JSON.stringify(syntheticSa));
    const b64Sa = Buffer.from(JSON.stringify(syntheticSa), 'utf8').toString('base64');

    const parsedQuoted = parseServiceAccountCredentialJson(quotedSa);
    const parsedDouble = parseServiceAccountCredentialJson(doubleStringifiedSa);
    const parsedB64 = parseServiceAccountCredentialJson(b64Sa);
    const parsedGarbage = parseServiceAccountCredentialJson('"vh-corrupted-not-json"');

    assert(
      parsedQuoted.valid &&
        parsedDouble.valid &&
        parsedB64.valid &&
        Boolean(parsedQuoted.parsed?.private_key.includes('\n')) &&
        !parsedGarbage.valid,
      'parseServiceAccountCredentialJson unwraps quoted/escaped/base64 JSON and rejects corrupted inputs cleanly'
    );

    // Malformed FIREBASE_SERVICE_ACCOUNT_JSON must surface 503 AUTH_SERVICE_UNAVAILABLE (never "invalid, forged, or expired")
    const prevSaEnv = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '"vh-corrupted-render-secret"';
    try {
      const validShapeLiveLikeJwt = makeFakeJwt(
        { alg: 'RS256', typ: 'JWT', kid: 'kid_1' },
        {
          iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
          aud: firebaseConfig.projectId,
          sub: 'live_like_uid',
          exp: Math.floor(Date.now() / 1000) + 3600,
        }
      );
      const misconfiguredHttp = await fetch(`${baseUrl}/api/commerce/sellers/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${validShapeLiveLikeJwt}`,
        },
        body: JSON.stringify({ storeName: 'Test Misconfigured' }),
      });
      const misconfiguredJson = await misconfiguredHttp.json();
      assert(
        misconfiguredHttp.status === 503 &&
          misconfiguredJson.error?.code === 'AUTH_SERVICE_UNAVAILABLE' &&
          !String(misconfiguredJson.error?.message || '').includes('forged'),
        'Malformed server FIREBASE_SERVICE_ACCOUNT_JSON returns 503 AUTH_SERVICE_UNAVAILABLE (never misleads user with "forged")'
      );
    } finally {
      if (prevSaEnv === undefined) {
        delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      } else {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevSaEnv;
      }
    }

    // -------------------------------------------------------------------------
    // 2. FRONTEND AUTHENTICATED FETCH CORE (REFRESH, REVOCATION, TIMEOUT, RETRY)
    // -------------------------------------------------------------------------
    console.log('\n[2/7] Frontend authenticatedFetchCore Recovery, Timeout & Safe Retry...');
    let refreshCount = 0;
    let fetchCalls = 0;
    const autoRefreshRes = await executeAuthenticatedFetch({
      url: 'https://api.local/test',
      getUser: () => ({
        uid: 'u_refresh',
        getIdToken: async (force?: boolean) => {
          if (force) {
            refreshCount++;
            return 'fresh_token_abc';
          }
          return 'stale_token_xyz';
        },
      }),
      fetchImpl: async (_url, init) => {
        fetchCalls++;
        const authHdr = new Headers(init?.headers).get('Authorization');
        if (authHdr === 'Bearer stale_token_xyz') {
          return new Response(
            JSON.stringify({ success: false, error: { code: 'TOKEN_EXPIRED', message: 'Expired', retryWithRefresh: true } }),
            { status: 401, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ success: true, tokenUsed: authHdr }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const autoRefreshData = await autoRefreshRes.json();
    assert(
      autoRefreshRes.status === 200 && refreshCount === 1 && fetchCalls === 2 && autoRefreshData.tokenUsed === 'Bearer fresh_token_abc',
      'Auto-refreshes Firebase ID token once on 401 TOKEN_EXPIRED and retries request cleanly'
    );

    // Revoked token must NOT retry infinitely — immediately triggers SessionExpiredError
    let revokedThrows = false;
    let revokedRefreshAttempts = 0;
    try {
      await executeAuthenticatedFetch({
        url: 'https://api.local/revoked',
        options: { dispatchSessionEvent: false },
        getUser: () => ({
          uid: 'u_revoked',
          getIdToken: async (force?: boolean) => {
            if (force) revokedRefreshAttempts++;
            return 'revoked_token';
          },
        }),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ success: false, error: { code: 'TOKEN_REVOKED', message: 'Revoked' } }),
            { status: 401, headers: { 'Content-Type': 'application/json' } }
          ),
      });
    } catch (err: any) {
      revokedThrows = isSessionExpiredError(err) && err.code === 'TOKEN_REVOKED';
    }
    assert(revokedThrows && revokedRefreshAttempts === 0, 'TOKEN_REVOKED skips refresh retry and throws SessionExpiredError immediately');

    // Non-idempotent POST must NEVER retry on 503 unless idempotentRetry=true
    let nonIdemPostAttempts = 0;
    const nonIdemPostRes = await executeAuthenticatedFetch({
      url: 'https://api.local/post-unsafe',
      options: { method: 'POST', dispatchSessionEvent: false },
      getUser: () => ({ uid: 'u1', getIdToken: async () => 'tok' }),
      fetchImpl: async () => {
        nonIdemPostAttempts++;
        return new Response(JSON.stringify({ error: 'busy' }), { status: 503 });
      },
    });
    assert(nonIdemPostRes.status === 503 && nonIdemPostAttempts === 1, 'Non-idempotent POST does not duplicate-retry on 503');

    let idemPostAttempts = 0;
    const idemPostRes = await executeAuthenticatedFetch({
      url: 'https://api.local/post-safe',
      options: { method: 'POST', idempotentRetry: true, maxTransientRetries: 1, dispatchSessionEvent: false },
      getUser: () => ({ uid: 'u1', getIdToken: async () => 'tok' }),
      fetchImpl: async () => {
        idemPostAttempts++;
        if (idemPostAttempts === 1) {
          return new Response(JSON.stringify({ error: 'busy' }), { status: 503 });
        }
        return new Response(JSON.stringify({ success: true }), { status: 201 });
      },
    });
    assert(idemPostRes.status === 201 && idemPostAttempts === 2, 'Idempotent POST with idempotentRetry=true retries safely on 503');

    // Timeout protection via AbortController
    let timeoutCaught = false;
    try {
      await executeAuthenticatedFetch({
        url: 'https://api.local/slow',
        options: { method: 'POST', timeoutMs: 500, dispatchSessionEvent: false },
        getUser: () => ({ uid: 'u_to', getIdToken: async () => 'tok' }),
        fetchImpl: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const abortErr = new Error('The operation was aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });
          }),
      });
    } catch (err: any) {
      timeoutCaught = String(err?.message || '').toLowerCase().includes('timed out');
    }
    assert(timeoutCaught, 'AbortController enforces bounded timeout without hanging caller');

    // End-to-end Bearer token flow: expired -> refresh -> two distinct verified users submitting seller applications
    const freshJwtUser1 = makeFakeJwt(
      { alg: 'RS256', typ: 'JWT', kid: 'k1' },
      {
        iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
        aud: firebaseConfig.projectId,
        sub: 'bearer_seller_u1',
        email: 'seller1@apaibay-test.com',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      'valid_sig_u1'
    );
    const freshJwtUser2 = makeFakeJwt(
      { alg: 'RS256', typ: 'JWT', kid: 'k1' },
      {
        iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
        aud: firebaseConfig.projectId,
        sub: 'bearer_seller_u2',
        email: 'seller2@apaibay-test.com',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      'valid_sig_u2'
    );

    __setTestAdminAuthVerifier({
      async verifyIdToken(tok: string) {
        if (tok === freshJwtUser1) {
          return { uid: 'bearer_seller_u1', email: 'seller1@apaibay-test.com', email_verified: true };
        }
        if (tok === freshJwtUser2) {
          return { uid: 'bearer_seller_u2', email: 'seller2@apaibay-test.com', email_verified: true };
        }
        const e: any = new Error('Firebase ID token has invalid signature');
        e.code = 'auth/argument-error';
        throw e;
      },
    });

    try {
      let u1RefreshCalled = 0;
      const u1Res = await executeAuthenticatedFetch({
        url: `${baseUrl}/api/commerce/sellers/apply`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          idempotentRetry: true,
          dispatchSessionEvent: false,
          body: JSON.stringify({
            storeName: 'Bearer Verified Store One',
            ownerName: 'Dara Chan',
            businessCountry: 'KH',
            businessAddress: '101 Street 51, Phnom Penh',
            contactInfo: { email: 'seller1@apaibay-test.com', phone: '+85512111222' },
          }),
        },
        getUser: () => ({
          uid: 'bearer_seller_u1',
          getIdToken: async (force?: boolean) => {
            if (force) {
              u1RefreshCalled++;
              return freshJwtUser1;
            }
            return expiredJwt;
          },
        }),
        fetchImpl: (input, init) => fetch(input, init),
      });
      const u1Body = await u1Res.json();

      const u2Res = await executeAuthenticatedFetch({
        url: `${baseUrl}/api/commerce/sellers/apply`,
        options: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          dispatchSessionEvent: false,
          body: JSON.stringify({
            storeName: 'Bearer Verified Store Two',
            ownerName: 'Bopha Sok',
            businessCountry: 'KH',
            businessAddress: '202 Street 63, Phnom Penh',
            contactInfo: { email: 'seller2@apaibay-test.com', phone: '+85512333444' },
          }),
        },
        getUser: () => ({
          uid: 'bearer_seller_u2',
          getIdToken: async () => freshJwtUser2,
        }),
        fetchImpl: (input, init) => fetch(input, init),
      });
      const u2Body = await u2Res.json();

      assert(
        u1Res.status === 201 &&
          u1RefreshCalled === 1 &&
          u1Body.seller?.sellerId === 'bearer_seller_u1' &&
          u1Body.seller?.verificationStatus === 'pending' &&
          u2Res.status === 201 &&
          u2Body.seller?.sellerId === 'bearer_seller_u2' &&
          u2Body.seller?.verificationStatus === 'pending' &&
          u1Body.seller?.storeName !== u2Body.seller?.storeName,
        'Two different verified users submit seller applications independently via Authorization Bearer tokens (including 401 expired refresh recovery)'
      );
    } finally {
      __resetAllTestHooks();
    }

    // -------------------------------------------------------------------------
    // 3. MULTI-USER CONCURRENCY: ATOMIC INVENTORY & IDEMPOTENT ORDERS
    // -------------------------------------------------------------------------
    console.log('\n[3/7] Concurrent Multi-User Checkout Contention & Order Idempotency...');
    const sellerA: AuthenticatedUser = {
      uid: 'seller_concurrent_a',
      email: 'sellera@apaibay.com',
      emailVerified: true,
      role: 'seller',
      canonicalRole: 'SELLER',
      isAdmin: false,
      isSeller: true,
      sellerId: 'seller_concurrent_a',
      accountStatus: 'active',
    };
    const sellerB: AuthenticatedUser = {
      uid: 'seller_concurrent_b',
      email: 'sellerb@apaibay.com',
      emailVerified: true,
      role: 'seller',
      canonicalRole: 'SELLER',
      isAdmin: false,
      isSeller: true,
      sellerId: 'seller_concurrent_b',
      accountStatus: 'active',
    };

    await setDoc(doc(db, 'sellers', sellerA.uid), {
      sellerId: sellerA.uid,
      ownerUid: sellerA.uid,
      storeName: 'Concurrent Store A',
      verificationStatus: 'verified',
      kycStatus: 'APPROVED',
      createdAt: new Date().toISOString(),
    });
    await setDoc(doc(db, 'sellers', sellerB.uid), {
      sellerId: sellerB.uid,
      ownerUid: sellerB.uid,
      storeName: 'Concurrent Store B',
      verificationStatus: 'verified',
      kycStatus: 'APPROVED',
      createdAt: new Date().toISOString(),
    });

    // Seed limited stock product (stock = 10)
    await setDoc(doc(db, 'products', 'prod_hot_10'), {
      id: 'prod_hot_10',
      name: 'Limited Edition Sensor',
      price: 25.0,
      stock: 10,
      stockCount: 10,
      inStock: true,
      status: 'active',
      sellerId: sellerA.uid,
      sku: 'SKU-HOT-10',
      image: 'https://example.com/hot10.jpg',
    });

    // 30 competing customers race to buy 1 unit each of a 10-unit product
    const competingBuyers = Array.from({ length: 30 }, (_, idx) => ({
      uid: `buyer_race_${idx}`,
      email: `buyer${idx}@example.com`,
      emailVerified: true,
      role: 'customer' as const,
      canonicalRole: 'CUSTOMER' as const,
      isAdmin: false,
      isSeller: false,
      isCustomer: true,
      accountStatus: 'active' as const,
    }));

    const raceOutcomes = await Promise.allSettled(
      competingBuyers.map((buyer, idx) =>
        OrderService.createOrderAtomically(
          {
            items: [{ productId: 'prod_hot_10', quantity: 1 }],
            shippingOption: 'standard',
            shippingAddress: {
              name: `Buyer ${idx}`,
              phone: '+85512000111',
              street: '123 Monivong Blvd',
              city: 'Phnom Penh',
              country: 'KH',
            },
            idempotencyKey: `race_order_key_${idx}`,
          },
          buyer
        )
      )
    );

    const raceFulfilled = raceOutcomes.filter((r) => r.status === 'fulfilled');
    const raceRejected = raceOutcomes.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    const insufficientErrors = raceRejected.filter((r) => (r.reason as any)?.code === 'INSUFFICIENT_STOCK');
    const hotSnapAfter = await getDoc(doc(db, 'products', 'prod_hot_10'));
    assert(
      raceFulfilled.length === 10 &&
        insufficientErrors.length === 20 &&
        hotSnapAfter.data()?.stock === 0 &&
        hotSnapAfter.data()?.inStock === false,
      `30 concurrent competing checkouts on 10 stock -> strictly 10 orders succeeded, 20 rejected (INSUFFICIENT_STOCK), final stock=0`
    );

    // 15 concurrent duplicate order submissions with the same idempotencyKey
    await setDoc(doc(db, 'products', 'prod_idem_50'), {
      id: 'prod_idem_50',
      name: 'Idempotent Gadget',
      price: 40.0,
      stock: 50,
      stockCount: 50,
      inStock: true,
      status: 'active',
      sellerId: sellerA.uid,
      sku: 'SKU-IDEM-50',
      image: 'https://example.com/idem50.jpg',
    });

    const dupBuyer = competingBuyers[0];
    const sharedOrderIdemKey = 'dup_checkout_attempt_same_session_1';
    const dupOrderResults = await Promise.all(
      Array.from({ length: 15 }, () =>
        OrderService.createOrderAtomically(
          {
            items: [{ productId: 'prod_idem_50', quantity: 2 }],
            shippingOption: 'standard',
            shippingAddress: {
              name: 'Duplicate Clicker',
              phone: '+85512999888',
              street: '45 Norodom Blvd',
              city: 'Phnom Penh',
              country: 'KH',
            },
            idempotencyKey: sharedOrderIdemKey,
          },
          dupBuyer
        )
      )
    );
    const uniqueDupOrderIds = new Set(dupOrderResults.map((o) => o.id).filter(Boolean));
    const idemProdAfter = await getDoc(doc(db, 'products', 'prod_idem_50'));
    assert(
      uniqueDupOrderIds.size === 1 && idemProdAfter.data()?.stock === 48,
      `15 simultaneous duplicate order calls -> strictly 1 orderId (${Array.from(uniqueDupOrderIds)[0]}) and stock decremented once (50 -> 48)`
    );

    // Cross-user idempotency misuse rejected
    let crossUserIdemRejected = false;
    try {
      await OrderService.createOrderAtomically(
        {
          items: [{ productId: 'prod_idem_50', quantity: 1 }],
          shippingOption: 'standard',
          shippingAddress: {
            name: 'Attacker',
            phone: '+85512000000',
            street: '1 St',
            city: 'Phnom Penh',
            country: 'KH',
          },
          idempotencyKey: sharedOrderIdemKey,
        },
        competingBuyers[1]
      );
    } catch (err: any) {
      crossUserIdemRejected = err?.code === 'IDEMPOTENCY_KEY_MISUSE';
    }
    assert(crossUserIdemRejected, 'Cross-user reuse of another user idempotency key blocked with IDEMPOTENCY_KEY_MISUSE');

    // -------------------------------------------------------------------------
    // 4. PAYMENT CONCURRENCY: NO DOUBLE PAYMENT INTENT OR DOUBLE CONFIRMATION
    // -------------------------------------------------------------------------
    console.log('\n[4/7] Concurrent Payment Intent Creation & Confirmation Locking...');
    const targetOrderId = Array.from(uniqueDupOrderIds)[0];

    // 10 concurrent createPaymentIntent calls for same order + idempotencyKey
    const intentRace = await Promise.all(
      Array.from({ length: 10 }, () =>
        PaymentService.createPaymentIntent(
          {
            orderId: targetOrderId,
            methodType: 'card',
            idempotencyKey: `pi_idem_${targetOrderId}`,
          },
          dupBuyer
        )
      )
    );
    const uniqueIntentIds = new Set(intentRace.map((r) => r.paymentIntent.id));
    assert(uniqueIntentIds.size === 1, `10 concurrent createPaymentIntent calls -> strictly 1 PaymentIntent (${Array.from(uniqueIntentIds)[0]})`);

    const intentId = Array.from(uniqueIntentIds)[0];

    // 10 concurrent confirmPayment calls on the SAME intentId -> strictly 1 processes & succeeds, remaining 9 get 409 conflict
    const confirmRace = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        PaymentService.confirmPayment(
          intentId,
          { simulationToken: 'sim_tok_visa_4242', safePaymentData: { last4: '4242', brand: 'Visa' } },
          dupBuyer
        )
      )
    );
    const confirmSucceeded = confirmRace.filter((r) => r.status === 'fulfilled');
    const confirmConflicts = confirmRace.filter(
      (r): r is PromiseRejectedResult =>
        r.status === 'rejected' && ((r.reason as any)?.statusCode === 409 || (r.reason as any)?.code?.includes('PAYMENT_ALREADY'))
    );
    assert(
      confirmSucceeded.length === 1 && confirmConflicts.length === 9,
      `10 concurrent confirmPayment calls on same intent -> strictly 1 confirmed paid, 9 rejected cleanly with 409 conflict`
    );

    // -------------------------------------------------------------------------
    // 5. MULTI-SELLER APPLICATION IDEMPOTENCY, CONCURRENT SELLERS & ISOLATION
    // -------------------------------------------------------------------------
    console.log('\n[5/7] Concurrent Seller Applications, Inventory Updates & Cross-Seller Isolation...');
    const applicantOne: AuthenticatedUser = {
      uid: 'applicant_concurrent_1',
      email: 'app1@example.com',
      emailVerified: true,
      role: 'customer',
      canonicalRole: 'CUSTOMER',
      isAdmin: false,
      isSeller: false,
      isCustomer: true,
      accountStatus: 'active',
    };

    // 10 concurrent duplicate POST /sellers/apply calls with same Idempotency-Key
    const dupSellerApplyRes = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${baseUrl}/api/commerce/sellers/apply`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'seller_apply_retry_1',
            'x-test-user': makeTestUserHeader(applicantOne),
          },
          body: JSON.stringify({
            storeName: 'Resilient Mekong Crafts',
            ownerName: 'Sophea Dara',
            businessCountry: 'KH',
            businessAddress: '22 Street 240, Phnom Penh',
            contactInfo: { email: 'app1@example.com', phone: '+85512345678' },
          }),
        })
      )
    );
    const dupSellerApplyJson = await Promise.all(dupSellerApplyRes.map((r) => r.json()));
    const created201 = dupSellerApplyRes.filter((r) => r.status === 201).length;
    const replayed200 = dupSellerApplyRes.filter((r) => r.status === 200).length;
    assert(
      created201 === 1 && replayed200 === 9 && dupSellerApplyJson.every((j) => j.seller?.verificationStatus === 'pending'),
      `10 simultaneous duplicate seller applications -> 1 created (201) + 9 idempotent replays (200), all strictly pending`
    );

    // 20 distinct concurrent sellers applying simultaneously
    const concurrentApplicants = Array.from({ length: 20 }, (_, i) => ({
      uid: `concurrent_applicant_${i}`,
      email: `merchant${i}@example.com`,
      emailVerified: true,
      role: 'customer' as const,
      canonicalRole: 'CUSTOMER' as const,
      isAdmin: false,
      isSeller: false,
      isCustomer: true,
      accountStatus: 'active' as const,
    }));
    const multiApplyResponses = await Promise.all(
      concurrentApplicants.map((u, i) =>
        fetch(`${baseUrl}/api/commerce/sellers/apply`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-test-user': makeTestUserHeader(u),
          },
          body: JSON.stringify({
            storeName: `Concurrent Merchant #${i}`,
            ownerName: `Owner ${i}`,
            businessCountry: 'KH',
            businessAddress: `Address ${i} Phnom Penh`,
            contactInfo: { email: u.email, phone: `+8551200${String(i).padStart(4, '0')}` },
          }),
        })
      )
    );
    const multiApplyBodies = await Promise.all(multiApplyResponses.map((r) => r.json()));
    const allIsolated = multiApplyResponses.every((r, idx) => r.status === 201 && multiApplyBodies[idx].seller?.sellerId === concurrentApplicants[idx].uid);
    assert(allIsolated, '20 distinct sellers applying concurrently remain 100% isolated with distinct sellerIds');

    // Cross-seller ownership protection (Seller B cannot mutate Seller A's product)
    const crossSellerInvRes = await fetch(`${baseUrl}/api/commerce/products/prod_idem_50/inventory`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-test-user': makeTestUserHeader(sellerB),
      },
      body: JSON.stringify({ stock: 999 }),
    });
    const crossSellerInvJson = await crossSellerInvRes.json();
    assert(
      crossSellerInvRes.status === 403 && crossSellerInvJson.error?.code === 'FORBIDDEN_SELLER_OWNERSHIP',
      'Seller B blocked from modifying Seller A inventory (403 FORBIDDEN_SELLER_OWNERSHIP)'
    );

    // Firestore contention retry verification (`runTransactionWithRetry` recovers from transient ABORTED errors)
    let contentionAttempts = 0;
    const recoveredVal = await runTransactionWithRetry(
      db,
      async () => {
        contentionAttempts++;
        if (contentionAttempts < 3) {
          const err: any = new Error('10 ABORTED: cross-transaction contention');
          err.code = 10;
          throw err;
        }
        return 'tx_committed';
      },
      { maxAttempts: 4, initialDelayMs: 5, maxDelayMs: 20 }
    );
    assert(recoveredVal === 'tx_committed' && contentionAttempts === 3, 'runTransactionWithRetry recovers cleanly after transient ABORTED contention');

    // -------------------------------------------------------------------------
    // 6. PER-USER RATE LIMITING WITHOUT CONCURRENT NAT COLLISION
    // -------------------------------------------------------------------------
    console.log('\n[6/7] Per-User Rate Limiting Isolation Across Concurrent Shared-IP Users...');
    const rlApp = express();
    rlApp.use((req, _res, next) => {
      const uid = req.headers['x-mock-uid'];
      if (typeof uid === 'string') {
        req.user = {
          uid,
          role: 'customer',
          canonicalRole: 'CUSTOMER',
          isAdmin: false,
          isSeller: false,
          isCustomer: true,
        };
      }
      next();
    });
    rlApp.get(
      '/limited',
      createRateLimiter({
        windowMs: 60000,
        maxRequests: 3,
        keyPrefix: 'test-nat',
        keyStrategy: 'user-or-ip',
        enforceInTest: true,
      }),
      (_req, res) => {
        res.json({ ok: true });
      }
    );

    const rlSrv: http.Server = await new Promise((resolve) => {
      const s = rlApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const rlPort = (rlSrv.address() as any).port;
    try {
      const userAStatuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const r = await fetch(`http://127.0.0.1:${rlPort}/limited`, {
          headers: { 'x-mock-uid': 'nat_user_a' },
        });
        userAStatuses.push(r.status);
      }
      const userBStatus = (
        await fetch(`http://127.0.0.1:${rlPort}/limited`, {
          headers: { 'x-mock-uid': 'nat_user_b' },
        })
      ).status;

      assert(
        userAStatuses[0] === 200 &&
          userAStatuses[2] === 200 &&
          userAStatuses[3] === 429 &&
          userBStatus === 200,
        'Rate limiter throttles abusive User A (429 on 4th req) while User B on same IP succeeds (200)'
      );
    } finally {
      await new Promise<void>((resolve) => rlSrv.close(() => resolve()));
    }

    // -------------------------------------------------------------------------
    // 7. MONITORING ACCURACY & STRICT PII / SECRET REDACTION
    // -------------------------------------------------------------------------
    console.log('\n[7/7] Telemetry Metrics & Strict Secret/PII Scrubbing...');
    const sensitiveToken = 'Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig123456';
    const fakeApiKey = 'AIzaSyDummySecretKey12345678901234567';
    const fakePem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----';

    const scrubbed = scrubString(`${sensitiveToken} key=${fakeApiKey} ${fakePem}`);
    assert(
      !scrubbed.includes('eyJhbGci') && !scrubbed.includes(fakeApiKey) && !scrubbed.includes('MIIEvQIBADANBgkqhkiG'),
      'scrubString strips Bearer JWTs, API keys, and PEM private keys'
    );

    const sanitizedPayload = sanitizeTelemetryData({
      idToken: 'eyJhbGciOiJSUzI1NiJ9.payload.sig',
      password: 'MySecretPassword123!',
      identityNumber: '012345678',
      fileBase64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA',
      safeOrderRef: 'ORD-SAFE-100',
    });
    assert(
      sanitizedPayload.idToken === '[REDACTED]' &&
        sanitizedPayload.password === '[REDACTED]' &&
        sanitizedPayload.identityNumber === '[REDACTED]' &&
        sanitizedPayload.fileBase64 === '[REDACTED]' &&
        sanitizedPayload.safeOrderRef === 'ORD-SAFE-100',
      'sanitizeTelemetryData redacts idToken, password, identityNumber, and base64 KYC payloads'
    );

    telemetryService.recordError('test_secret_leak_check', new Error(`Auth fail with ${sensitiveToken}`), {
      authorization: sensitiveToken,
      identityNumber: 'KH-99887766',
      documentData: 'data:application/pdf;base64,JVBERi0xLjQK',
      endpoint: '/api/commerce/kyc/documents',
    });

    const superAdmin: AuthenticatedUser = {
      uid: 'super_admin_monitor',
      email: 'asapcambodia.tcc@gmail.com',
      emailVerified: true,
      role: 'SUPER_ADMIN',
      canonicalRole: 'SUPER_ADMIN',
      isAdmin: true,
      isSuperAdmin: true,
      isSeller: false,
      accountStatus: 'active',
    };

    const healthRes = await fetch(`${baseUrl}/api/admin/health`, {
      headers: { 'x-test-user': makeTestUserHeader(superAdmin) },
    });
    const healthJson = await healthRes.json();
    const serializedHealth = JSON.stringify(healthJson);

    const tel = healthJson.data?.telemetry;
    const healthTelemetryValid =
      healthRes.status === 200 &&
      healthJson.success === true &&
      (tel?.totalRequests || 0) > 0 &&
      (tel?.authFailures?.total || 0) >= 2 &&
      (tel?.authFailures?.byReason?.MISSING_TOKEN || 0) >= 1 &&
      (tel?.authFailures?.byReason?.TOKEN_EXPIRED || 0) >= 1 &&
      Array.isArray(tel?.endpoints) &&
      tel.endpoints.length > 0;
    assert(
      healthTelemetryValid,
      'Admin /api/admin/health reports live telemetry request counts, auth failure reasons, and endpoint latency buckets'
    );

    assert(
      !serializedHealth.includes('sig123456') &&
        !serializedHealth.includes('KH-99887766') &&
        !serializedHealth.includes('JVBERi0xLjQK') &&
        !serializedHealth.includes(fakeApiKey),
      'Serialized /api/admin/health response contains ZERO raw tokens, API keys, identity numbers, or KYC base64 payloads'
    );

    // Launch Audit Security Hardening Checks
    assert(
      !healthRes.headers.get('x-powered-by'),
      'Express X-Powered-By fingerprinting header is disabled'
    );

    const hstsRes = await fetch(`${baseUrl}/api/health`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    assert(
      hstsRes.headers.get('strict-transport-security')?.includes('max-age=31536000') === true,
      'Strict-Transport-Security header is emitted for HTTPS proxied traffic'
    );

    await setDoc(doc(db, 'orders', 'ORD-AUDIT-OWNERSHIP-1'), {
      id: 'ORD-AUDIT-OWNERSHIP-1',
      customerUid: 'owner_alice_1',
      total: 120.0,
      currency: 'USD',
      status: 'Placed',
    });
    const otherBuyer: AuthenticatedUser = {
      uid: 'other_buyer_2',
      email: 'other@example.com',
      emailVerified: true,
      role: 'customer',
      canonicalRole: 'CUSTOMER',
      isAdmin: false,
      isSeller: false,
      accountStatus: 'active',
    };
    const crossEstRes = await fetch(`${baseUrl}/api/payments/crypto/estimate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-user': makeTestUserHeader(otherBuyer),
      },
      body: JSON.stringify({ orderId: 'ORD-AUDIT-OWNERSHIP-1', cryptoKey: 'usdt_bep20' }),
    });
    assert(
      crossEstRes.status === 403,
      'POST /api/payments/crypto/estimate blocks cross-user order total lookup (403)'
    );

    const prevPayEnv = process.env.PAYMENT_ENVIRONMENT;
    const prevNowSecret = process.env.NOWPAYMENTS_IPN_SECRET;
    try {
      process.env.PAYMENT_ENVIRONMENT = 'production';
      delete process.env.NOWPAYMENTS_IPN_SECRET;
      const forgedPayload = {
        payment_id: 'pi_forged_audit',
        payment_status: 'finished',
        price_amount: 100,
        price_currency: 'usd',
      };
      const testSecretSig = CryptoPaymentProvider.generateIpnSignature(forgedPayload, 'test_nowpayments_ipn_secret');
      const prodFailClosed = await WebhookService.handleProviderWebhook('nowpayments', forgedPayload, {
        'x-nowpayments-sig': testSecretSig,
      });
      assert(
        prodFailClosed.statusCode === 401 && prodFailClosed.success === false,
        'NOWPayments webhook rejects fallback test secret when PAYMENT_ENVIRONMENT=production and NOWPAYMENTS_IPN_SECRET is unset'
      );
    } finally {
      if (prevPayEnv === undefined) delete process.env.PAYMENT_ENVIRONMENT;
      else process.env.PAYMENT_ENVIRONMENT = prevPayEnv;
      if (prevNowSecret === undefined) delete process.env.NOWPAYMENTS_IPN_SECRET;
      else process.env.NOWPAYMENTS_IPN_SECRET = prevNowSecret;
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('\n=============================================================================');
  console.log(`SUMMARY: ${passCount} PASSED, ${failCount} FAILED`);
  console.log('=============================================================================');

  if (failCount > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test suite error:', err);
  process.exit(1);
});
