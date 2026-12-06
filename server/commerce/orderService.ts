import crypto from 'crypto';
import {
  db,
  doc,
  runTransactionWithRetry,
} from '../repositories/serverFirestore';
import { ServerProductRepository } from '../repositories/serverProductRepository';
import { calculateAuthoritativeShipping } from './shippingService';
import { validateAuthoritativeCoupon } from './couponService';
import { AuthenticatedUser } from '../auth/roles';
import { CreateOrderRequest, OrderItemInput } from '../validation/orderValidation';
import { Product } from '../../src/types';
import { SellerLedgerService } from './sellerLedgerService';

export class CommerceError extends Error {
  constructor(
    public code: string,
    message: string,
    public statusCode: number = 400,
    public details?: any
  ) {
    super(message);
    this.name = 'CommerceError';
  }
}

export interface OrderItemSnapshot {
  productId: string;
  name: string;
  sku: string;
  image: string;
  unitPrice: number;
  quantity: number;
  subtotal: number;
  selectedColor?: string;
  selectedSize?: string;
  sellerId: string;
}

export interface AuthoritativeQuote {
  items: Array<{
    productId: string;
    name: string;
    unitPrice: number;
    quantity: number;
    subtotal: number;
  }>;
  subtotal: number;
  shippingFee: number;
  shippingOption: string;
  carrier: string;
  estimatedDelivery: string;
  discount: number;
  couponCode?: string;
  total: number;
}

export class OrderService {
  /**
   * Generates a fully authoritative pricing quote server-side.
   */
  static async calculateQuote(
    items: OrderItemInput[],
    shippingOption: string = 'standard',
    couponCode?: string
  ): Promise<AuthoritativeQuote> {
    if (!items || items.length === 0) {
      throw new CommerceError('EMPTY_CART', 'Cart contains no items to quote.', 400);
    }

    let subtotal = 0;
    const quotedItems: AuthoritativeQuote['items'] = [];

    for (const item of items) {
      const product = await ServerProductRepository.getCanonicalProduct(item.productId);
      if (!product) {
        throw new CommerceError('PRODUCT_NOT_FOUND', `Product '${item.productId}' not found in canonical catalogue.`, 404);
      }
      if (product.status === 'archived' || product.status === 'draft') {
        throw new CommerceError(
          'PRODUCT_UNAVAILABLE',
          `Product '${product.name}' is currently ${product.status} and cannot be purchased.`,
          400,
          { productId: product.id, status: product.status }
        );
      }

      const unitPrice = parseFloat(product.price.toFixed(2));
      const itemSubtotal = parseFloat((unitPrice * item.quantity).toFixed(2));

      quotedItems.push({
        productId: product.id,
        name: product.name,
        unitPrice,
        quantity: item.quantity,
        subtotal: itemSubtotal,
      });

      subtotal += itemSubtotal;
    }

    subtotal = parseFloat(subtotal.toFixed(2));

    const shipping = calculateAuthoritativeShipping(shippingOption, subtotal);
    const couponResult = await validateAuthoritativeCoupon(couponCode, subtotal);
    const discount = couponResult.discount;

    const total = Math.max(0, parseFloat((subtotal + shipping.fee - discount).toFixed(2)));

    return {
      items: quotedItems,
      subtotal,
      shippingFee: shipping.fee,
      shippingOption: shipping.id,
      carrier: shipping.carrier,
      estimatedDelivery: shipping.estimatedDelivery,
      discount,
      couponCode: couponResult.couponCode,
      total,
    };
  }

  /**
   * Places an order atomically with transactional idempotency checking,
   * stock verification, inventory decrement, and price snapshots.
   */
  static async createOrderAtomically(
    input: CreateOrderRequest,
    user: AuthenticatedUser
  ): Promise<any> {
    // 1. Pre-verify canonical products exist
    const uniqueProductIds = Array.from(new Set(input.items.map((i) => i.productId)));
    const productMap = new Map<string, Product>();

    for (const pid of uniqueProductIds) {
      const canonical = await ServerProductRepository.getCanonicalProduct(pid);
      if (!canonical) {
        throw new CommerceError('PRODUCT_NOT_FOUND', `Product '${pid}' does not exist in canonical catalogue.`, 404);
      }
      if (canonical.status === 'archived' || canonical.status === 'draft') {
        throw new CommerceError(
          'PRODUCT_UNAVAILABLE',
          `Product '${canonical.name}' is currently ${canonical.status} and cannot be purchased.`,
          400,
          { productId: canonical.id, status: canonical.status }
        );
      }
      productMap.set(pid, canonical);
    }

    // 2. Aggregate requested quantities per product to catch duplicates in items array
    const requestedQuantities = new Map<string, number>();
    for (const item of input.items) {
      const current = requestedQuantities.get(item.productId) || 0;
      requestedQuantities.set(item.productId, current + item.quantity);
    }

    // 3. Atomic Firestore Transaction with contention retry:
    //    Idempotency lookup + stock check + decrement + order write + idempotency write
    const createdOrReplayed = await runTransactionWithRetry(db, async (transaction) => {
      // Step A1: Transactional Idempotency check (prevents concurrent duplicate order creation)
      if (input.idempotencyKey) {
        const idempRef = doc(db, 'idempotency_keys', input.idempotencyKey);
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists()) {
          const idempData = idempSnap.data();
          const boundUid = idempData?.customerUid || idempData?.userId;
          if (boundUid && boundUid !== user.uid && !user.isAdmin) {
            throw new CommerceError(
              'IDEMPOTENCY_KEY_MISUSE',
              'Idempotency key belongs to another user account.',
              403
            );
          }
          if (idempData?.orderId) {
            const existingOrderRef = doc(db, 'orders', idempData.orderId);
            const orderSnap = await transaction.get(existingOrderRef);
            if (orderSnap.exists()) {
              return {
                id: orderSnap.id,
                ...orderSnap.data(),
                _idempotentReplay: true,
              };
            }
          }
        }
      }

      // Step A2: Read live stock inside transaction (all reads before writes)
      const liveStockMap = new Map<string, number>();

      for (const pid of uniqueProductIds) {
        const prodRef = doc(db, 'products', pid);
        const prodSnap = await transaction.get(prodRef);

        let liveStock = 20; // Default fallback if field omitted
        if (prodSnap.exists()) {
          const data = prodSnap.data();
          if (data.status === 'archived' || data.status === 'draft') {
            throw new CommerceError(
              'PRODUCT_UNAVAILABLE',
              `Product '${data.name || pid}' is currently ${data.status} and cannot be purchased.`,
              400,
              { productId: pid, status: data.status }
            );
          }
          liveStock = typeof data.stock === 'number' ? data.stock : (typeof data.stockCount === 'number' ? data.stockCount : 20);
        } else {
          const preloaded = productMap.get(pid);
          liveStock = preloaded?.stock ?? preloaded?.stockCount ?? 20;
        }

        const requested = requestedQuantities.get(pid) || 0;
        if (liveStock < requested) {
          const pName = productMap.get(pid)?.name || pid;
          throw new CommerceError(
            'INSUFFICIENT_STOCK',
            `Insufficient stock for '${pName}'. Available: ${liveStock}, Requested: ${requested}.`,
            400,
            { productId: pid, availableStock: liveStock, requestedQuantity: requested }
          );
        }

        liveStockMap.set(pid, liveStock);
      }

      // Step B: Authoritative pricing calculation
      let authoritativeSubtotal = 0;
      const itemSnapshots: OrderItemSnapshot[] = [];

      for (const item of input.items) {
        const product = productMap.get(item.productId)!;
        const unitPrice = parseFloat(product.price.toFixed(2));
        const itemSubtotal = parseFloat((unitPrice * item.quantity).toFixed(2));

        itemSnapshots.push({
          productId: product.id,
          name: product.name,
          sku: product.sku || `SKU-${product.id.slice(-6).toUpperCase()}`,
          image: product.image || '',
          unitPrice,
          quantity: item.quantity,
          subtotal: itemSubtotal,
          selectedColor: item.selectedColor || null,
          selectedSize: item.selectedSize || null,
          sellerId: product.sellerId || product.seller?.name || 'seller-apaibay-official',
        });

        authoritativeSubtotal += itemSubtotal;
      }

      authoritativeSubtotal = parseFloat(authoritativeSubtotal.toFixed(2));

      // Step C: Authoritative shipping and discount
      const shipping = calculateAuthoritativeShipping(input.shippingOption || 'standard', authoritativeSubtotal);
      const coupon = await validateAuthoritativeCoupon(input.couponCode, authoritativeSubtotal);
      const discount = coupon.discount;
      const total = Math.max(0, parseFloat((authoritativeSubtotal + shipping.fee - discount).toFixed(2)));

      // Generate collision-resistant order ID inside attempt
      const orderId = `ORD-${Date.now().toString().slice(-6)}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const nowIso = new Date().toISOString();

      // Step D: Decrement stock for each product
      for (const pid of uniqueProductIds) {
        const prodRef = doc(db, 'products', pid);
        const currentStock = liveStockMap.get(pid)!;
        const requested = requestedQuantities.get(pid)!;
        const newStock = Math.max(0, currentStock - requested);

        transaction.update(prodRef, {
          stock: newStock,
          stockCount: newStock,
          inStock: newStock > 0,
          updatedAt: nowIso,
        });
      }

      // Step E: Create historical order document
      const orderDocRef = doc(db, 'orders', orderId);
      const orderPayload = {
        id: orderId,
        customerUid: user.uid,
        customerEmail: user.email || '',
        date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        items: itemSnapshots,
        subtotal: authoritativeSubtotal,
        shipping: shipping.fee,
        shippingFee: shipping.fee,
        shippingOption: shipping.id,
        discount,
        couponCode: coupon.couponCode || null,
        total,
        status: 'Placed',
        orderStatus: 'Placed',
        paymentStatus: 'pending', // Pending real payment settlement
        paymentMethod: input.paymentMethod || 'card',
        shippingAddress: input.shippingAddress,
        trackingNumber: '',
        carrier: shipping.carrier,
        estimatedDelivery: shipping.estimatedDelivery,
        trackingHistory: [
          {
            id: `evt_placed_${orderId}`,
            status: 'Placed',
            carrier: shipping.carrier,
            notes: 'Order confirmed & inventory reserved on Apaibay Marketplace.',
            source: 'platform',
            updatedByUid: user.uid,
            createdAt: nowIso,
          },
        ],
        idempotencyKey: input.idempotencyKey || null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      transaction.set(orderDocRef, orderPayload);

      // Step F: Save idempotency key atomically inside transaction
      if (input.idempotencyKey) {
        const idempRef = doc(db, 'idempotency_keys', input.idempotencyKey);
        transaction.set(idempRef, {
          orderId,
          customerUid: user.uid,
          createdAt: nowIso,
        });
      }

      return orderPayload;
    });

    // Record server-authoritative commission ledger entries idempotently on fresh creation
    if (!createdOrReplayed?._idempotentReplay) {
      await SellerLedgerService.recordOrderCommissions(createdOrReplayed);
    }

    return createdOrReplayed;
  }
}
