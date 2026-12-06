# Security Summary

**Reviewed Files**: 27 (Frontend auth/checkout/seller/admin modules, Express server, commerce/payment/KYC/monitoring backend, Firestore/Storage security rules, CI workflows, and live production endpoints at `https://apaibay.com`)
**Issues Resolved**: 3 code-level fixes applied; external live deployment and cloud configuration items documented as Needs Follow-Up

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Production Webhook Signature Verification | `server/payment/webhookService.ts` | 127 | NOWPayments/crypto webhook verification fell back to the string `'test_nowpayments_ipn_secret'` when `NOWPAYMENTS_IPN_SECRET` was unset, even if `PAYMENT_ENVIRONMENT=production`. | High | Fixed | Added an explicit production fail-closed guard (`!config.ipnSecret && PaymentConfigService.isProduction()`) that rejects unsigned/fallback-signed IPN webhooks with HTTP 401 while keeping `PAYMENT_ENVIRONMENT=sandbox` behavior intact. |
| Cross-User Order Total Access | `server/routes/paymentRoutes.ts` | 379 | `POST /api/payments/crypto/estimate` fetched any `orderId` without verifying that the authenticated caller owned the order or was an admin. | Medium | Fixed | Added an ownership check comparing `orderData.customerUid || orderData.userId` against `req.user.uid` (or `req.user.isAdmin`), returning HTTP 403 `FORBIDDEN_ORDER_ACCESS` for unauthorized callers. |
| Server Fingerprinting & Transport Hardening | `server.ts` | 82, 141 | Express emitted `X-Powered-By: Express` on responses and did not emit `Strict-Transport-Security` on HTTPS proxied responses. | Low | Fixed | Disabled `x-powered-by` (`app.disable('x-powered-by')`) and added `Strict-Transport-Security: max-age=31536000; includeSubDomains` when `req.secure` or `x-forwarded-proto` is `https`. |
| Live Firebase Storage Bucket | `firebase-applet-config.json` / Firebase Console | — | Live `/api/health/ready` on `https://apaibay.com` reports HTTP 503 `storage_unavailable` because `apaibay-marketplace-premium.firebasestorage.app` returns `bucket.exists() === false`. | Critical | Needs Follow-Up | User action required in Firebase/GCP Console to provision or grant Admin SDK IAM access to `apaibay-marketplace-premium.firebasestorage.app` (or align the bucket name) without altering rules/data here. |
| Live CORS Allowlist Configuration | `server.ts` / Render Env | 20–54 | Live `OPTIONS https://apaibay.com/api/commerce/orders` returns `403` because `APP_URL` is unset or does not match `https://apaibay.com` in Render production settings. | Critical | Needs Follow-Up | User action required on Render to set `APP_URL=https://apaibay.com` and `ALLOWED_ORIGINS=https://www.apaibay.com` and redeploy the latest build. |
| Stale Production Build & Dependency Advisories | Render Deploy / `package.json` | — | Live site serves an older bundle (`index-iOemaT1l.js`, Nov 24) lacking `authenticatedFetch` session recovery and recent backend fixes; `bun audit` also reports 11 transitive advisories (`@grpc/grpc-js`, `body-parser`, `qs`, `re2js`, `source-map-js`, `vite`). | High | Needs Follow-Up | Trigger a fresh Render deploy after setting environment variables and schedule dependency minor/patch updates in a dedicated maintenance cycle. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Firebase Authentication & Role Guards | `server/auth/verifyFirebaseUser.ts` | Verifies Firebase ID tokens server-side via Firebase Admin SDK against project `apaibay-marketplace-premium`, distinguishes missing/expired/invalid tokens, and checks Firestore user suspension and admin roles cleanly. |
| Seller KYC & PII Isolation | `server/commerce/kycService.ts`, `firestore.rules`, `storage.rules` | Stores private KYC payloads in `seller_kyc` and private uploads in `/kyc_documents/*` with direct client reads/writes denied; serves signed HMAC download tokens (`KYC_VIEW_TOKEN_SECRET` mandatory in production). |
| Payment Sandbox Isolation & Order Pricing | `server/payment/paymentConfig.ts`, `server/commerce/orderService.ts` | Keeps `PAYMENT_ENVIRONMENT=sandbox` isolated from live charges; blocks unverified Wing gateways in production; computes order totals, taxes, shipping, and commissions server-side during atomic checkout. |
| CORS & Security Headers | `server.ts` | Enforces explicit `APP_URL` / `ALLOWED_ORIGINS` allowlist in `NODE_ENV=production`, sets `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Strict-Transport-Security`, and `X-Frame-Options: DENY` + `Cache-Control: no-store` on `/api/*`. |

---

## PoC Verification

### 1. NOWPayments Production Webhook Fails Closed Without Secret
#### Summary
| Field | Value |
|---|---|
| Issue Type | Fallback Webhook Secret Bypass Risk |
| Impact | High |
| Affected File | `server/payment/webhookService.ts:127-138` |
| Test Scenario | Send a forged `nowpayments` IPN webhook payload signed with `'test_nowpayments_ipn_secret'` while `PAYMENT_ENVIRONMENT=production` and `NOWPAYMENTS_IPN_SECRET` is unset. |

#### How It Was Fixed
Added an explicit guard checking `!config.ipnSecret && PaymentConfigService.isProduction()` before attempting HMAC verification, forcing `isValidSignature = false` and preventing fallback to `'test_nowpayments_ipn_secret'` or static test bypass strings in production.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Signed webhook payload arrives at `WebhookService.handleProviderWebhook('nowpayments', ...)` | Enters `nowpayments` branch at line 120 |
| 2 | `if (!config.ipnSecret && PaymentConfigService.isProduction())` evaluates `true` at line 127 | Sets `isValidSignature = false` at line 129 |
| 3 | Reaches `if (!isValidSignature)` at line 148 and returns `{ success: false, statusCode: 401 }` | **Handled Safely** (verified by `test-production-hardening.ts`) |

---

### 2. Cross-User Order Ownership Enforcement on Crypto Estimate
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Ownership Check (Horizontal Access) |
| Impact | Medium |
| Affected File | `server/routes/paymentRoutes.ts:379-386` |
| Test Scenario | Authenticated non-admin user `other_buyer_2` sends `POST /api/payments/crypto/estimate` with `{ "orderId": "ORD-AUDIT-OWNERSHIP-1" }` belonging to `owner_alice_1`. |

#### How It Was Fixed
Reads `orderOwnerUid = orderData.customerUid || orderData.userId` and verifies `req.user.isAdmin || orderOwnerUid === req.user.uid` before returning a quote based on `orderData.total`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request passes `verifyFirebaseUser` and reaches `POST /crypto/estimate` handler at line 357 | Fetches `orders/ORD-AUDIT-OWNERSHIP-1` at line 373 |
| 2 | Ownership check at line 380 compares `orderOwnerUid` (`owner_alice_1`) to `req.user.uid` (`other_buyer_2`) | Evaluates unauthorized (`!isAdmin && mismatch`) |
| 3 | Returns HTTP `403` with `FORBIDDEN_ORDER_ACCESS` at line 381 | **Handled Safely** (verified by `test-production-hardening.ts`) |

---

### 3. Express Fingerprint Suppression & HTTPS Transport Security Header
#### Summary
| Field | Value |
|---|---|
| Issue Type | Server Information Disclosure & Missing HSTS Header |
| Impact | Low |
| Affected File | `server.ts:82, 141-143` |
| Test Scenario | Request `GET /api/health` through an HTTPS reverse proxy (`x-forwarded-proto: https`). |

#### How It Was Fixed
Called `app.disable('x-powered-by')` on Express initialization and emitted `Strict-Transport-Security: max-age=31536000; includeSubDomains` whenever `req.secure || req.headers['x-forwarded-proto'] === 'https'`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | HTTP request arrives at Express app configured with `app.disable('x-powered-by')` at line 82 | `X-Powered-By` header is omitted |
| 2 | Security header middleware checks `req.secure || req.headers['x-forwarded-proto'] === 'https'` at line 141 | Emits `Strict-Transport-Security` header at line 142 |
| 3 | Response returns status 200 without `x-powered-by` and with `strict-transport-security` | **Handled Safely** (verified by `test-production-hardening.ts`) |

### Automated Verification Runs
- `NODE_ENV=test npx tsx scripts/test-production-hardening.ts`: **36 PASSED, 0 FAILED**
- `NODE_ENV=test npx tsx scripts/test-search-input.ts`: **30 PASSED, 0 FAILED**
- `npm run test:all`: **All 22 test suites PASSED (exit 0)**
- `npm run build` (`vite build` + `esbuild server.ts`): **SUCCEEDED (exit 0)**
