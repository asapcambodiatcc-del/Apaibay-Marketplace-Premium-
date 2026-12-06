import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  query,
  where,
  orderBy,
  onSnapshot,
} from 'firebase/firestore';
import { db, auth } from '../../services/firebase/config';
import { authenticatedFetch, SessionExpiredError } from '../../services/authenticatedFetch';
import { handleFirestoreError, OperationType } from '../../services/firebase/firestoreErrors';
import { Order, CartItem } from '../../types';
import { OrderRepository } from '../OrderRepository';

const ORDERS_COLLECTION = 'orders';
const PRODUCTS_COLLECTION = 'products';

export class FirebaseOrderRepository implements OrderRepository {
  async getAll(): Promise<Order[]> {
    const current = auth.currentUser;
    try {
      const colRef = collection(db, ORDERS_COLLECTION);
      const q = current ? query(colRef, where('customerUid', '==', current.uid)) : query(colRef);
      const snap = await getDocs(q);
      const orders = snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<Order, 'id'>),
      }));

      if (orders.length > 0) {
        return orders.sort(
          (a, b) => new Date(b.createdAt || b.date || 0).getTime() - new Date(a.createdAt || a.date || 0).getTime()
        );
      }
    } catch (error) {
      console.warn('Orders query fallback:', error);
    }

    if (current) {
      try {
        const res = await authenticatedFetch('/api/commerce/orders', {
          dispatchSessionEvent: false,
        });
        const body = await res.json();
        if (res.ok && body.success && Array.isArray(body.orders)) {
          return body.orders as Order[];
        }
      } catch {
        // Non-blocking fallback
      }
    }

    return [];
  }

  async getById(id: string): Promise<Order | null> {
    const current = auth.currentUser;
    try {
      const docRef = doc(db, ORDERS_COLLECTION, id);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        return { id: snap.id, ...(snap.data() as Omit<Order, 'id'>) };
      }
    } catch (error) {
      if (!current) {
        handleFirestoreError(error, OperationType.GET, `${ORDERS_COLLECTION}/${id}`);
      }
    }

    if (current) {
      try {
        const res = await authenticatedFetch(`/api/commerce/orders/${encodeURIComponent(id)}`, {
          dispatchSessionEvent: false,
        });
        const body = await res.json();
        if (res.ok && body.success && body.order) {
          return body.order as Order;
        }
      } catch {
        // Ignore and return null
      }
    }

    return null;
  }

  async create(orderData: Omit<Order, 'id'>): Promise<Order> {
    const current = auth.currentUser;
    if (!current) {
      throw new SessionExpiredError('Please sign in to complete your purchase securely.', 'MISSING_TOKEN');
    }

    const providedKey = typeof (orderData as any).idempotencyKey === 'string' && (orderData as any).idempotencyKey.trim()
      ? (orderData as any).idempotencyKey.trim()
      : undefined;
    const idempotencyKey = providedKey || `idemp_${current.uid}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    const response = await authenticatedFetch('/api/commerce/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      idempotentRetry: true,
      body: JSON.stringify({
        items: orderData.items.map((item) => ({
          productId: item.product.id,
          quantity: item.quantity,
          selectedColor: item.selectedColor,
          selectedSize: item.selectedSize,
        })),
        shippingOption: (orderData.shippingFee === 14.99 || orderData.shipping === 14.99) ? 'express' : 'standard',
        couponCode: (orderData as any).couponCode || undefined,
        shippingAddress: {
          name: orderData.shippingAddress.name || (orderData.shippingAddress as any).fullName || 'Customer',
          street: orderData.shippingAddress.street,
          city: orderData.shippingAddress.city || (orderData.shippingAddress as any).provinceCity || '',
          state: orderData.shippingAddress.state || (orderData.shippingAddress as any).provinceCity || 'Region',
          postalCode: orderData.shippingAddress.postalCode || '12000',
          country: orderData.shippingAddress.country || 'Cambodia',
          phone: orderData.shippingAddress.phone,
          provinceCity: (orderData.shippingAddress as any).provinceCity,
          district: (orderData.shippingAddress as any).district,
          deliveryNotes: (orderData.shippingAddress as any).deliveryNotes,
        },
        paymentMethod: (orderData as any).paymentMethod || 'card',
        idempotencyKey,
      }),
    });

    const result = await response.json();
    if (!response.ok || !result.success || !result.order) {
      const errorMsg = result?.error?.message || 'Order creation rejected by commerce authority.';
      throw new Error(errorMsg);
    }

    return result.order;
  }

  listenUserOrders(uid: string, callback: (orders: Order[]) => void): () => void {
    if (!uid) {
      callback([]);
      return () => {};
    }
    const colRef = collection(db, ORDERS_COLLECTION);
    const q = query(colRef, where('customerUid', '==', uid));
    return onSnapshot(
      q,
      (snap) => {
        const orders = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<Order, 'id'>),
        }));
        callback(orders);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, ORDERS_COLLECTION);
      }
    );
  }
}
