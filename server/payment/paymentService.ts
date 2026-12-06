import crypto from 'crypto';
import {
  db,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  query,
  where,
  runTransactionWithRetry,
} from '../repositories/serverFirestore';
import { AuthenticatedUser } from '../auth/roles';
import { CommerceError } from '../commerce/orderService';
import {
  PaymentIntent,
  Payment,
  PaymentMethodType,
  PaymentProvider,
  PaymentStatus,
} from './paymentTypes';
import { validatePaymentTransition } from './paymentStateMachine';
import { PaymentEventService } from './paymentEventService';
import { IdempotencyService } from './idempotencyService';
import { defaultSandboxProvider } from './providers/sandboxProvider';
import { PaymentProviderRegistry } from './paymentProviderRegistry';
import { PaymentConfigService } from './paymentConfig';
import { SellerLedgerService } from '../commerce/sellerLedgerService';

export interface CreatePaymentIntentInput {
  orderId: string;
  methodType?: PaymentMethodType;
  provider?: PaymentProvider;
  idempotencyKey?: string;
  forgedAmount?: number; // Malicious client attempt (MUST BE IGNORED)
  forgedCurrency?: string; // Malicious client attempt (MUST BE IGNORED)
  forgedStatus?: string; // Malicious client attempt (MUST BE IGNORED)
  safeMetadata?: Record<string, any>;
}

export class PaymentService {
  /**
   * POST /api/payments/intents
   * Authoritative Payment Intent creation.
   * NEVER trusts client amount or currency.
   * Derives exact total from Phase 4B order document.
   */
  static async createPaymentIntent(
    input: CreatePaymentIntentInput,
    user: AuthenticatedUser
  ): Promise<{ paymentIntent: PaymentIntent; _idempotentReplay?: boolean }> {
    if (!input.orderId || typeof input.orderId !== 'string') {
      throw new CommerceError('INVALID_INPUT', 'orderId is required.', 400);
    }

    // 1. Pre-check Idempotency Service (verifies user binding & payload hash)
    if (input.idempotencyKey) {
      const idempCheck = await IdempotencyService.check(input.idempotencyKey, user.uid);
      if (idempCheck.hit && idempCheck.cachedResult) {
        return {
          paymentIntent: idempCheck.cachedResult,
          _idempotentReplay: true,
        };
      }
    }

    const methodType: PaymentMethodType = input.methodType || 'card';
    const targetProvider: PaymentProvider = input.provider || PaymentProviderRegistry.resolveProviderForMethod(methodType);

    // State machine validation (created -> pending)
    const transitionCheck = validatePaymentTransition('created', 'pending', {
      user,
      actorType: user.isAdmin ? 'admin' : 'customer',
      isOwner: true,
    });
    if (!transitionCheck.allowed) {
      throw new CommerceError(transitionCheck.code || 'INVALID_TRANSITION', transitionCheck.message || 'Transition denied', 400);
    }

    let adapter;
    try {
      adapter = PaymentProviderRegistry.getAdapter(targetProvider);
    } catch (adapterErr: any) {
      throw new CommerceError('PROVIDER_NOT_CONFIGURED', adapterErr.message, 400);
    }

    // 2. Atomic Transaction: Verify order ownership, paymentStatus, active intents & idempotency atomically
    const txOutcome = await runTransactionWithRetry(db, async (transaction) => {
      if (input.idempotencyKey) {
        const keyRef = doc(db, 'idempotency_keys', input.idempotencyKey);
        const keySnap = await transaction.get(keyRef);
        if (keySnap.exists()) {
          const data = keySnap.data() as any;
          const boundUser = data.userId || data.customerUid;
          if (boundUser && boundUser !== user.uid && !user.isAdmin) {
            throw new CommerceError('IDEMPOTENCY_KEY_MISUSE', 'Cross-user idempotency key reuse is strictly prohibited.', 403);
          }
          if (data.resultData) {
            return { existingIntent: data.resultData as PaymentIntent, replay: true };
          }
        }
      }

      const orderRef = doc(db, 'orders', input.orderId);
      const orderSnap = await transaction.get(orderRef);

      if (!orderSnap.exists()) {
        throw new CommerceError('ORDER_NOT_FOUND', `Order #${input.orderId} does not exist.`, 404);
      }

      const orderData = orderSnap.data() as any;
      const orderOwnerUid = orderData.customerUid || orderData.userId;
      if (orderOwnerUid !== user.uid && !user.isAdmin) {
        throw new CommerceError(
          'FORBIDDEN_ORDER_OWNERSHIP',
          'You are not authorized to create a payment for this order.',
          403
        );
      }

      if (orderData.paymentStatus === 'paid') {
        throw new CommerceError(
          'ORDER_ALREADY_PAID',
          `Order #${input.orderId} is already paid.`,
          400
        );
      }

      // Check existing active intents atomically inside transaction
      const paymentsQuery = query(collection(db, 'payments'), where('orderId', '==', input.orderId));
      const activeSnaps = await transaction.get(paymentsQuery);
      for (const d of activeSnaps.docs) {
        const p = d.data() as any;
        if (p.status === 'pending' || p.status === 'requires_action' || p.status === 'processing') {
          return {
            existingIntent: {
              id: d.id,
              orderId: p.orderId,
              customerUid: p.customerUid,
              amount: p.amount,
              currency: p.currency,
              status: p.status,
              methodType: p.method || p.methodType || 'card',
              provider: p.provider || 'sandbox',
              clientSecret: p.clientSecret || `sbx_sec_${d.id}`,
              attemptsCount: p.attemptsCount || 1,
              actionRequired: p.actionRequired,
              sandboxMode: true,
              safeMetadata: p.safeMetadata,
              createdAt: p.createdAt,
              updatedAt: p.updatedAt,
            } as PaymentIntent,
            replay: true,
          };
        }
      }

      const authoritativeAmount = parseFloat(Number(orderData.total).toFixed(2));
      const authoritativeCurrency = (orderData.currency || 'USD').toUpperCase();
      if (isNaN(authoritativeAmount) || authoritativeAmount <= 0) {
        throw new CommerceError('INVALID_ORDER_TOTAL', 'Authoritative order total must be greater than zero.', 400);
      }

      const intentId = `pi_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
      const providerIntent = await adapter.createPaymentIntent({
        intentId,
        orderId: input.orderId,
        amount: authoritativeAmount,
        currency: authoritativeCurrency,
        methodType,
        customerUid: user.uid,
        safeMetadata: input.safeMetadata,
      });

      const isSandboxMode = adapter.isSandbox;
      const now = new Date().toISOString();
      const paymentIntent: PaymentIntent = {
        id: intentId,
        orderId: input.orderId,
        customerUid: user.uid,
        amount: authoritativeAmount,
        currency: authoritativeCurrency,
        status: 'pending',
        methodType,
        provider: targetProvider,
        clientSecret: providerIntent.clientSecret,
        idempotencyKey: input.idempotencyKey,
        attemptsCount: 0,
        sandboxMode: isSandboxMode,
        safeMetadata: {
          ...providerIntent.safeDetails,
          orderId: input.orderId,
        },
        createdAt: now,
        updatedAt: now,
      };

      transaction.set(doc(db, 'payments', intentId), paymentIntent);

      if (input.idempotencyKey) {
        transaction.set(doc(db, 'idempotency_keys', input.idempotencyKey), {
          key: input.idempotencyKey,
          userId: user.uid,
          operation: 'payment_intent_create',
          createdAt: now,
          resultData: paymentIntent,
        });
      }

      return { createdIntent: paymentIntent, isSandboxMode, replay: false };
    });

    if (txOutcome.replay && txOutcome.existingIntent) {
      return {
        paymentIntent: txOutcome.existingIntent,
        _idempotentReplay: true,
      };
    }

    const paymentIntent = txOutcome.createdIntent!;
    if (input.idempotencyKey) {
      await IdempotencyService.save(
        input.idempotencyKey,
        user.uid,
        'payment_intent_create',
        paymentIntent
      );
    }

    // Write Append-Only Audit Event
    await PaymentEventService.recordEvent({
      paymentId: paymentIntent.id,
      orderId: input.orderId,
      eventType: 'payment_intent_created',
      previousStatus: null,
      newStatus: 'pending',
      actorType: user.isAdmin ? 'admin' : 'customer',
      actorUid: user.uid,
      provider: targetProvider,
      idempotencyKey: input.idempotencyKey,
      safeMetadata: {
        amount: paymentIntent.amount,
        currency: paymentIntent.currency,
        method: methodType,
        provider: targetProvider,
        isSandbox: txOutcome.isSandboxMode,
      },
    });

    return { paymentIntent };
  }

  /**
   * POST /api/payments/intents/:intentId/confirm
   * Executes or simulates payment processing with the Sandbox Provider.
   * Enforces pending -> processing -> (paid | requires_action | failed)
   */
  static async confirmPayment(
    intentId: string,
    params: {
      simulationToken?: string;
      safePaymentData?: { last4?: string; brand?: string };
    },
    user: AuthenticatedUser
  ): Promise<{ payment: PaymentIntent; orderStatus: string; paymentStatus: PaymentStatus }> {
    const paymentRef = doc(db, 'payments', intentId);

    // 1. Atomically claim 'processing' status inside transaction (blocks concurrent double confirm)
    const claimed = await runTransactionWithRetry(db, async (tx) => {
      const snap = await tx.get(paymentRef);
      if (!snap.exists()) {
        throw new CommerceError('PAYMENT_INTENT_NOT_FOUND', `Payment intent #${intentId} not found.`, 404);
      }

      const current = snap.data() as PaymentIntent;

      if (current.customerUid !== user.uid && !user.isAdmin) {
        throw new CommerceError('FORBIDDEN_PAYMENT_ACCESS', 'You are not authorized to process this payment.', 403);
      }

      if (current.status === 'processing') {
        throw new CommerceError(
          'PAYMENT_ALREADY_PROCESSING',
          'Payment confirmation is already in progress.',
          409
        );
      }
      if (current.status === 'paid') {
        throw new CommerceError(
          'PAYMENT_ALREADY_PAID',
          'This payment intent has already been paid.',
          409
        );
      }

      const toProcessingCheck = validatePaymentTransition(current.status, 'processing', {
        user,
        actorType: 'system',
      });
      if (!toProcessingCheck.allowed) {
        throw new CommerceError(
          toProcessingCheck.code || 'INVALID_PAYMENT_STATE_TRANSITION',
          toProcessingCheck.message || `Cannot confirm payment in status '${current.status}'.`,
          400
        );
      }

      const claimNow = new Date().toISOString();
      const processingDoc: PaymentIntent = {
        ...current,
        status: 'processing',
        updatedAt: claimNow,
      };
      tx.set(paymentRef, processingDoc);
      return { previousStatus: current.status, claimedIntent: processingDoc };
    });

    const current = claimed.claimedIntent;

    // Audit transition to processing
    await PaymentEventService.recordEvent({
      paymentId: intentId,
      orderId: current.orderId,
      eventType: 'payment_processing',
      previousStatus: claimed.previousStatus,
      newStatus: 'processing',
      actorType: 'system',
      actorUid: user.uid,
      provider: current.provider || 'sandbox',
    });

    // 2. Call Provider Adapter via Registry
    const adapter = PaymentProviderRegistry.getAdapter(current.provider || 'sandbox');
    const providerResult = await adapter.processPayment({
      intentId,
      orderId: current.orderId,
      amount: current.amount,
      currency: current.currency,
      methodType: current.methodType,
      customerUid: current.customerUid,
      simulationToken: params.simulationToken,
      safePaymentData: params.safePaymentData,
    });

    const now = new Date().toISOString();
    const orderRef = doc(db, 'orders', current.orderId);
    const updatedPayment = await runTransactionWithRetry(db, async (tx) => {
      const latestSnap = await tx.get(paymentRef);
      const latest = (latestSnap.exists() ? latestSnap.data() : current) as PaymentIntent;
      const finalized: PaymentIntent = {
        ...latest,
        status: providerResult.status,
        attemptsCount: (latest.attemptsCount || 0) + 1,
        lastAttempt: providerResult.attempt,
        failure: providerResult.failure,
        actionRequired: providerResult.actionRequired,
        updatedAt: now,
      };
      tx.set(paymentRef, finalized);

      if (providerResult.status === 'paid') {
        tx.update(orderRef, {
          paymentStatus: 'paid',
          updatedAt: now,
        });
      } else if (providerResult.status === 'failed') {
        tx.update(orderRef, {
          paymentStatus: 'failed',
          updatedAt: now,
        });
      }
      return finalized;
    });

    const newOrderStatus = 'Processing';

    if (providerResult.status === 'paid') {
      await SellerLedgerService.confirmPaymentSettlement(current.orderId);

      await PaymentEventService.recordEvent({
        paymentId: intentId,
        orderId: current.orderId,
        eventType: 'payment_paid',
        previousStatus: 'processing',
        newStatus: 'paid',
        actorType: 'system',
        actorUid: user.uid,
        provider: current.provider || 'sandbox',
        safeMetadata: {
          transactionReference: providerResult.transactionReference,
          amount: current.amount,
        },
      });
    } else if (providerResult.status === 'requires_action') {
      await PaymentEventService.recordEvent({
        paymentId: intentId,
        orderId: current.orderId,
        eventType: 'payment_requires_action',
        previousStatus: 'processing',
        newStatus: 'requires_action',
        actorType: 'system',
        actorUid: user.uid,
        provider: current.provider || 'sandbox',
        safeMetadata: {
          challengeId: providerResult.actionRequired?.challengeId,
        },
      });
    } else if (providerResult.status === 'failed') {
      await PaymentEventService.recordEvent({
        paymentId: intentId,
        orderId: current.orderId,
        eventType: 'payment_failed',
        previousStatus: 'processing',
        newStatus: 'failed',
        actorType: 'system',
        actorUid: user.uid,
        provider: current.provider || 'sandbox',
        safeMetadata: {
          failureCode: providerResult.failure?.code,
          failureMessage: providerResult.failure?.message,
        },
      });
    }

    return {
      payment: updatedPayment,
      orderStatus: newOrderStatus,
      paymentStatus: providerResult.status,
    };
  }

  /**
   * POST /api/payments/intents/:intentId/action
   * Completes a challenge when payment is in `requires_action` state (e.g. 3DS / OTP simulation).
   */
  static async completeAction(
    intentId: string,
    params: { challengeId: string; simulationOutcome?: 'approve' | 'reject' },
    user: AuthenticatedUser
  ): Promise<{ payment: PaymentIntent; paymentStatus: PaymentStatus }> {
    const paymentRef = doc(db, 'payments', intentId);

    // Atomically claim 'processing' from 'requires_action' so concurrent action retries cannot double-settle
    const current = await runTransactionWithRetry(db, async (tx) => {
      const snap = await tx.get(paymentRef);
      if (!snap.exists()) {
        throw new CommerceError('PAYMENT_INTENT_NOT_FOUND', `Payment intent #${intentId} not found.`, 404);
      }

      const existing = snap.data() as PaymentIntent;
      if (existing.customerUid !== user.uid && !user.isAdmin) {
        throw new CommerceError('FORBIDDEN_PAYMENT_ACCESS', 'Access denied.', 403);
      }

      if (existing.status !== 'requires_action') {
        throw new CommerceError(
          'INVALID_PAYMENT_STATE',
          `Payment is in '${existing.status}' state; requires_action is needed to complete challenge.`,
          existing.status === 'processing' || existing.status === 'paid' ? 409 : 400
        );
      }

      const claimedDoc: PaymentIntent = {
        ...existing,
        status: 'processing',
        updatedAt: new Date().toISOString(),
      };
      tx.set(paymentRef, claimedDoc);
      return claimedDoc;
    });

    // Call provider to confirm challenge
    const adapter = PaymentProviderRegistry.getAdapter(current.provider || 'sandbox');
    const providerResult = await adapter.confirmAction({
      intentId,
      challengeId: params.challengeId,
      simulationOutcome: params.simulationOutcome,
    });

    const now = new Date().toISOString();
    const orderRef = doc(db, 'orders', current.orderId);
    const updatedPayment = await runTransactionWithRetry(db, async (tx) => {
      const finalized: PaymentIntent = {
        ...current,
        status: providerResult.status,
        actionRequired: undefined,
        failure: providerResult.failure,
        lastAttempt: providerResult.attempt,
        updatedAt: now,
      };
      tx.set(paymentRef, finalized);

      if (providerResult.status === 'paid') {
        tx.update(orderRef, {
          paymentStatus: 'paid',
          updatedAt: now,
        });
      } else {
        tx.update(orderRef, {
          paymentStatus: 'failed',
          updatedAt: now,
        });
      }
      return finalized;
    });

    if (providerResult.status === 'paid') {
      await SellerLedgerService.confirmPaymentSettlement(current.orderId);

      await PaymentEventService.recordEvent({
        paymentId: intentId,
        orderId: current.orderId,
        eventType: 'payment_action_succeeded',
        previousStatus: 'requires_action',
        newStatus: 'paid',
        actorType: 'customer',
        actorUid: user.uid,
        provider: current.provider || 'sandbox',
      });
    } else {
      await PaymentEventService.recordEvent({
        paymentId: intentId,
        orderId: current.orderId,
        eventType: 'payment_failed',
        previousStatus: 'requires_action',
        newStatus: 'failed',
        actorType: 'customer',
        actorUid: user.uid,
        provider: current.provider || 'sandbox',
      });
    }

    return { payment: updatedPayment, paymentStatus: providerResult.status };
  }

  /**
   * POST /api/payments/intents/:intentId/cancel
   * Cancels a pending payment.
   */
  static async cancelPayment(
    intentId: string,
    user: AuthenticatedUser
  ): Promise<{ payment: PaymentIntent; status: 'cancelled' }> {
    const paymentRef = doc(db, 'payments', intentId);
    const snap = await getDoc(paymentRef);

    if (!snap.exists()) {
      throw new CommerceError('PAYMENT_INTENT_NOT_FOUND', `Payment intent #${intentId} not found.`, 404);
    }

    const current = snap.data() as PaymentIntent;

    const isOwner = current.customerUid === user.uid;
    const transitionCheck = validatePaymentTransition(current.status, 'cancelled', {
      user,
      actorType: user.isAdmin ? 'admin' : 'customer',
      isOwner,
    });

    if (!transitionCheck.allowed) {
      throw new CommerceError(
        transitionCheck.code || 'FORBIDDEN_CANCELLATION',
        transitionCheck.message || 'Cannot cancel this payment.',
        transitionCheck.code?.startsWith('FORBIDDEN') ? 403 : 400
      );
    }

    const now = new Date().toISOString();
    const updatedPayment: PaymentIntent = {
      ...current,
      status: 'cancelled',
      updatedAt: now,
    };

    await setDoc(paymentRef, updatedPayment);

    await PaymentEventService.recordEvent({
      paymentId: intentId,
      orderId: current.orderId,
      eventType: 'payment_cancelled',
      previousStatus: current.status,
      newStatus: 'cancelled',
      actorType: user.isAdmin ? 'admin' : 'customer',
      actorUid: user.uid,
      provider: 'sandbox',
    });

    return { payment: updatedPayment, status: 'cancelled' };
  }

  /**
   * POST /api/payments/:paymentId/refund
   * Refunds a paid transaction (Admin or privileged backend only).
   */
  static async refundPayment(
    paymentId: string,
    refundAmount: number | undefined,
    reason: string | undefined,
    user: AuthenticatedUser
  ): Promise<{ payment: PaymentIntent; status: 'refunded' | 'partially_refunded' }> {
    if (!user.isAdmin) {
      throw new CommerceError('FORBIDDEN_REFUND', 'Only administrators can issue refunds.', 403);
    }

    const paymentRef = doc(db, 'payments', paymentId);
    const snap = await getDoc(paymentRef);

    if (!snap.exists()) {
      throw new CommerceError('PAYMENT_NOT_FOUND', `Payment #${paymentId} not found.`, 404);
    }

    const current = snap.data() as PaymentIntent;

    // Validate amount boundaries
    const previouslyRefunded = Number(current.safeMetadata?.refundedAmount || 0);
    const remaining = Math.max(0, current.amount - previouslyRefunded);

    if (refundAmount !== undefined) {
      if (typeof refundAmount !== 'number' || isNaN(refundAmount) || refundAmount <= 0) {
        throw new CommerceError('INVALID_REFUND_AMOUNT', 'Refund amount must be a positive number.', 400);
      }
      if (refundAmount > remaining + 0.001) {
        throw new CommerceError(
          'REFUND_EXCEEDS_CAPTURED_AMOUNT',
          `Refund amount ($${refundAmount.toFixed(2)}) exceeds remaining captured balance ($${remaining.toFixed(2)}).`,
          400
        );
      }
    }

    const amountToRefund = refundAmount !== undefined ? refundAmount : remaining;
    const totalRefunded = parseFloat((previouslyRefunded + amountToRefund).toFixed(2));
    const isPartial = totalRefunded < current.amount - 0.001;
    const targetStatus: PaymentStatus = isPartial ? 'partially_refunded' : 'refunded';

    const transitionCheck = validatePaymentTransition(current.status, targetStatus, {
      user,
      actorType: 'admin',
    });

    if (!transitionCheck.allowed) {
      throw new CommerceError(
        transitionCheck.code || 'INVALID_REFUND_TRANSITION',
        transitionCheck.message || 'Cannot refund payment in current state.',
        400
      );
    }

    const adapter = PaymentProviderRegistry.getAdapter(current.provider || 'sandbox');
    const providerRefund = await adapter.refundPayment({
      paymentId,
      amount: amountToRefund,
      currency: current.currency,
      reason,
    });

    const now = new Date().toISOString();
    const updatedPayment: PaymentIntent = {
      ...current,
      status: targetStatus,
      safeMetadata: {
        ...current.safeMetadata,
        refundedAmount: totalRefunded,
        lastRefundAmount: amountToRefund,
        refundReason: reason,
        refundReference: providerRefund.refundReference,
      },
      updatedAt: now,
    };

    await setDoc(paymentRef, updatedPayment);
    const orderRef = doc(db, 'orders', current.orderId);
    const orderUpdate: Record<string, any> = {
      paymentStatus: targetStatus,
      updatedAt: now,
    };
    if (targetStatus === 'refunded') {
      orderUpdate.status = 'Cancelled';
    }
    await updateDoc(orderRef, orderUpdate);

    // Record server-authoritative refund adjustment in seller ledger idempotently
    try {
      const refundRatio = current.amount > 0 ? Math.min(1, totalRefunded / current.amount) : 1;
      await SellerLedgerService.recordOrderAdjustment(current.orderId, 'refund_adjustment', reason, refundRatio);
    } catch (ledgerErr: any) {
      console.warn('[PaymentService] Non-blocking refund adjustment warning:', ledgerErr?.message || 'Unknown error');
    }

    await PaymentEventService.recordEvent({
      paymentId,
      orderId: current.orderId,
      eventType: targetStatus === 'refunded' ? 'payment_refunded' : 'payment_partially_refunded',
      previousStatus: current.status,
      newStatus: targetStatus,
      actorType: 'admin',
      actorUid: user.uid,
      provider: current.provider || 'sandbox',
      safeMetadata: {
        refundReference: providerRefund.refundReference,
        refundedAmount: amountToRefund,
        totalRefundedSoFar: totalRefunded,
        originalPaymentAmount: current.amount,
        reason,
      },
    });

    return { payment: updatedPayment, status: targetStatus };
  }

  /**
   * GET /api/payments/intents/:intentId
   * Retrieves single payment intent with customer ownership check.
   */
  static async getPaymentIntent(intentId: string, user: AuthenticatedUser): Promise<PaymentIntent> {
    const paymentRef = doc(db, 'payments', intentId);
    const snap = await getDoc(paymentRef);

    if (!snap.exists()) {
      throw new CommerceError('PAYMENT_NOT_FOUND', `Payment #${intentId} not found.`, 404);
    }

    const data = snap.data() as PaymentIntent;
    if (data.customerUid !== user.uid && !user.isAdmin) {
      throw new CommerceError('FORBIDDEN_PAYMENT_ACCESS', 'You are not authorized to view this payment.', 403);
    }

    return data;
  }
}
