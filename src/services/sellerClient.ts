import { auth, db } from './firebase/config';
import { doc, getDoc, collection, getDocs } from 'firebase/firestore';
import { authenticatedFetch, isSessionExpiredError } from './authenticatedFetch';
import { parseApiJsonResponse, extractApiErrorMessage } from './httpResponse';
import {
  Seller,
  SellerLedgerEntry,
  SellerFinancialSummary,
  SellerPayoutRequest,
  PayoutDestination,
  SellerKycRecord,
  KycHistoryEvent,
  KycDocumentRecord,
  IdentityDocumentType,
  Order,
  OrderDispute,
  Product,
} from '../types';

export interface SellerProductPayload {
  name: string;
  price: number;
  originalPrice?: number;
  category: string;
  brand?: string;
  image?: string;
  secondaryImage?: string | null;
  gallery?: string[];
  videoUrl?: string | null;
  description?: string;
  stock?: number;
  sku?: string;
  features?: string[];
  tags?: string[];
  status?: 'active' | 'draft';
}

export class SellerClient {

  /**
   * Submits a new seller application with default 'pending' status.
   * Routes strictly through trusted backend so PII is isolated into /seller_kyc/{uid}
   * and public /sellers/{uid} never receives raw email, phone, address, or document refs.
   */
  static async apply(payload: {
    storeName: string;
    ownerName?: string;
    description: string;
    businessCountry?: string;
    businessAddress?: string;
    productCategories?: string[];
    businessType?: 'individual' | 'registered_business' | 'enterprise';
    contactInfo?: { phone?: string; address?: string; email?: string };
    websiteUrl?: string;
    documents?: string[];
    logo?: string;
    idempotencyKey?: string;
  }): Promise<Seller> {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('Authentication required. Please sign in before submitting a seller application.');
    }

    if (!payload.storeName || typeof payload.storeName !== 'string' || payload.storeName.trim().length === 0) {
      throw new Error('Store name is required.');
    }

    if (payload.storeName.trim().length > 150) {
      throw new Error('Store name must not exceed 150 characters.');
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (payload.idempotencyKey) {
      headers['Idempotency-Key'] = payload.idempotencyKey;
    }

    const res = await authenticatedFetch('/api/commerce/sellers/apply', {
      method: 'POST',
      headers,
      idempotentRetry: Boolean(payload.idempotencyKey),
      body: JSON.stringify({
        storeName: payload.storeName.trim(),
        ownerName: (() => {
          const candidate = (payload.ownerName || user.displayName || '').trim();
          return /[^\s@]+@[^\s@]+\.[^\s@]+/i.test(candidate) || candidate.includes('@') ? '' : candidate;
        })(),
        description: (payload.description || '').trim(),
        businessCountry: (payload.businessCountry || 'KH').trim().toUpperCase(),
        businessAddress: (payload.businessAddress || payload.contactInfo?.address || '').trim(),
        productCategories:
          payload.productCategories && payload.productCategories.length > 0
            ? payload.productCategories
            : ['general'],
        businessType: payload.businessType || 'individual',
        websiteUrl: (payload.websiteUrl || '').trim(),
        documents: payload.documents || [],
        logo:
          payload.logo ||
          user.photoURL ||
          'https://images.unsplash.com/photo-1472851294608-062f824d29cc?w=120',
        contactInfo: {
          email: payload.contactInfo?.email || user.email || '',
          phone: payload.contactInfo?.phone || '',
          address: payload.businessAddress || payload.contactInfo?.address || '',
        },
        ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
      }),
    });

    const body = await parseApiJsonResponse<any>(res, 'Failed to submit seller application.');
    if (!res.ok || !body.success || !body.seller) {
      throw new Error(extractApiErrorMessage(body, 'Failed to submit seller application.'));
    }

    return body.seller as Seller;
  }

  /**
   * Retrieves currently logged in user's seller profile (with owner PII hydrated from /seller_kyc via backend).
   */
  static async getMySeller(): Promise<Seller | null> {
    const user = auth.currentUser;
    if (!user) return null;

    // 1. Authoritative backend API (combines public /sellers/{uid} + owner private /seller_kyc/{uid})
    try {
      const res = await authenticatedFetch('/api/commerce/sellers/me', {
        dispatchSessionEvent: false,
      });
      const body = await parseApiJsonResponse<any>(res, 'Failed to load seller profile.');
      if (body.success) {
        return body.applied ? body.seller : null;
      }
    } catch (err) {
      if (isSessionExpiredError(err)) {
        // Allow non-PII doc fallback on passive load
      }
    }

    // 2. Fallback to non-PII public summary doc
    try {
      const sellerRef = doc(db, 'sellers', user.uid);
      const snap = await getDoc(sellerRef);
      if (snap.exists()) {
        return snap.data() as Seller;
      }
    } catch (fsErr) {
      console.warn('[SellerClient] Direct Firestore getMySeller note:', fsErr);
    }

    return null;
  }

  /**
   * Admin-only: Lists all registered sellers & applicants (enriched via backend KYC permissions).
   */
  static async listSellers(): Promise<Seller[]> {
    // 1. Authoritative Admin API (returns /sellers enriched with /seller_kyc contact fields)
    try {
      const res = await authenticatedFetch('/api/commerce/sellers', {
        dispatchSessionEvent: false,
      });
      const body = await parseApiJsonResponse<any>(res, 'Failed to list sellers.');
      if (res.ok && body.success && Array.isArray(body.sellers)) {
        return body.sellers;
      }
    } catch {
      // ignore
    }

    // 2. Fallback to client Firestore collection query (non-PII summary only)
    try {
      const sellersCol = collection(db, 'sellers');
      const snap = await getDocs(sellersCol);
      if (!snap.empty) {
        const list = snap.docs.map((d) => ({ sellerId: d.id, ...d.data() } as Seller));
        list.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
        return list;
      }
    } catch (fsErr) {
      console.warn('[SellerClient] Direct Firestore listSellers note:', fsErr);
    }

    return [];
  }

  /**
   * Admin-only: Approves, rejects, or suspends a seller application via authoritative backend review.
   */
  static async reviewSeller(
    sellerId: string,
    status: 'verified' | 'approved' | 'rejected' | 'under_review' | 'suspended' | 'pending',
    rejectionReason?: string
  ): Promise<Seller> {
    const canonicalStatus: 'verified' | 'rejected' | 'under_review' | 'suspended' | 'pending' =
      status === 'approved' ? 'verified' : status;

    const res = await authenticatedFetch(`/api/commerce/sellers/${encodeURIComponent(sellerId)}/review`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: canonicalStatus, rejectionReason }),
    });
    const body = await parseApiJsonResponse<any>(
      res,
      'Failed to review seller application. Administrator permissions required.'
    );
    if (!res.ok || !body.success || !body.seller) {
      throw new Error(
        extractApiErrorMessage(
          body,
          'Failed to review seller application. Administrator permissions required.'
        )
      );
    }
    return body.seller as Seller;
  }

  /**
   * Publishes or saves a draft product listing on behalf of verified seller.
   */
  static async publishProduct(
    productData: SellerProductPayload,
    options?: {
      idempotencyKey?: string;
      transport?: (url: string, init: RequestInit) => Promise<Response>;
    }
  ): Promise<Product> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (options?.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    const requestInit: RequestInit = {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...productData,
        ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      }),
    };

    const res = options?.transport
      ? await options.transport('/api/commerce/products', requestInit)
      : await authenticatedFetch('/api/commerce/products', {
          ...requestInit,
          idempotentRetry: Boolean(options?.idempotencyKey),
        });

    const body = await parseApiJsonResponse<any>(res, 'Failed to publish product listing.');
    if (!res.ok || !body.success || !body.product) {
      throw new Error(extractApiErrorMessage(body, 'Failed to publish product listing.'));
    }
    return body.product as Product;
  }

  /**
   * Updates editable details for an owned product listing (preserves id, slug, sellerId, and order history).
   */
  static async updateProduct(
    productId: string,
    updates: Partial<SellerProductPayload>,
    options?: {
      transport?: (url: string, init: RequestInit) => Promise<Response>;
    }
  ): Promise<Product> {
    const url = `/api/commerce/products/${encodeURIComponent(productId)}`;
    const requestInit: RequestInit = {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(updates),
    };

    const res = options?.transport
      ? await options.transport(url, requestInit)
      : await authenticatedFetch(url, requestInit);

    const body = await parseApiJsonResponse<any>(res, 'Failed to update product listing.');
    if (!res.ok || !body.success || !body.product) {
      throw new Error(extractApiErrorMessage(body, 'Failed to update product listing.'));
    }
    return body.product as Product;
  }

  /**
   * Soft-archives an owned product listing without deleting its record or historical orders.
   */
  static async archiveProduct(productId: string): Promise<Product> {
    const res = await authenticatedFetch(`/api/commerce/products/${encodeURIComponent(productId)}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });

    const body = await parseApiJsonResponse<any>(res, 'Failed to archive product listing.');
    if (!res.ok || !body.success || !body.product) {
      throw new Error(extractApiErrorMessage(body, 'Failed to archive product listing.'));
    }
    return body.product as Product;
  }

  /**
   * Updates stock count for an owned product listing.
   */
  static async updateProductInventory(
    productId: string,
    stock: number
  ): Promise<{ productId: string; stock: number; inStock: boolean }> {
    const res = await authenticatedFetch(`/api/commerce/products/${encodeURIComponent(productId)}/inventory`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ stock }),
    });

    const body = await parseApiJsonResponse<any>(res, 'Failed to update product inventory.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to update product inventory.'));
    }
    return {
      productId: body.productId,
      stock: body.stock,
      inStock: body.inStock,
    };
  }

  /**
   * Retrieves orders containing products owned by the authenticated seller.
   */
  static async getMySellerOrders(): Promise<Order[]> {
    const res = await authenticatedFetch('/api/commerce/orders');
    const body = await parseApiJsonResponse<any>(res, 'Failed to retrieve store orders.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to retrieve store orders.'));
    }
    return body.orders || [];
  }

  /**
   * Updates fulfillment status for an owned order (Processing, Shipped, or Cancelled),
   * optionally recording shipping carrier & tracking details alongside the status change.
   */
  static async updateSellerOrderStatus(
    orderId: string,
    status: 'Processing' | 'Shipped' | 'Cancelled',
    trackingPayload?: {
      carrier: string;
      trackingNumber: string;
      trackingUrl?: string;
      shippedAt?: string;
      notes?: string;
    }
  ): Promise<Order> {
    const res = await authenticatedFetch(`/api/commerce/orders/${encodeURIComponent(orderId)}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status,
        ...(trackingPayload || {}),
      }),
    });
    const body = await parseApiJsonResponse<any>(res, 'Failed to update order fulfillment status.');
    if (!res.ok || !body.success || !body.order) {
      throw new Error(extractApiErrorMessage(body, 'Failed to update order fulfillment status.'));
    }
    return body.order as Order;
  }

  /**
   * Records or updates carrier shipping & tracking details for the authenticated seller's items in an order.
   */
  static async updateOrderTracking(
    orderId: string,
    payload: {
      carrier: string;
      trackingNumber: string;
      trackingUrl?: string;
      shippedAt?: string;
      notes?: string;
      markAsShipped?: boolean;
    }
  ): Promise<Order> {
    const res = await authenticatedFetch(`/api/commerce/orders/${encodeURIComponent(orderId)}/tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await parseApiJsonResponse<any>(res, 'Failed to update shipping tracking.');
    if (!res.ok || !body.success || !body.order) {
      throw new Error(extractApiErrorMessage(body, 'Failed to update shipping tracking.'));
    }
    return body.order as Order;
  }

  /**
   * Lists customer disputes scoped to the authenticated seller's orders.
   */
  static async getMyDisputes(): Promise<OrderDispute[]> {
    const res = await authenticatedFetch('/api/commerce/disputes');
    const body = await parseApiJsonResponse<any>(res, 'Failed to retrieve order disputes.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to retrieve order disputes.'));
    }
    return body.disputes || [];
  }

  /**
   * Retrieves seller financial ledger & commission accounting summary.
   */
  static async getLedger(sellerId?: string): Promise<{
    entries: SellerLedgerEntry[];
    summary: SellerFinancialSummary;
  }> {
    const url = sellerId ? `/api/commerce/sellers/ledger?sellerId=${encodeURIComponent(sellerId)}` : '/api/commerce/sellers/ledger';
    const res = await authenticatedFetch(url);
    const body = await parseApiJsonResponse<any>(res, 'Failed to fetch seller ledger.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to fetch seller ledger.'));
    }
    return body.data;
  }

  /**
   * Submits a withdrawal request from available cleared balances.
   */
  static async requestPayout(
    amount: number,
    destination: PayoutDestination,
    sellerId?: string,
    currency: string = 'USD'
  ): Promise<SellerPayoutRequest> {
    const res = await authenticatedFetch('/api/commerce/sellers/payouts/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount, destination, sellerId, currency }),
    });

    const body = await parseApiJsonResponse<any>(res, 'Failed to submit withdrawal request.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to submit withdrawal request.'));
    }
    return body.payout;
  }

  /**
   * Lists payout requests for current seller or with filters.
   */
  static async getPayouts(status?: string, sellerId?: string): Promise<SellerPayoutRequest[]> {
    const params = new URLSearchParams();
    if (status) params.append('status', status);
    if (sellerId) params.append('sellerId', sellerId);
    const queryStr = params.toString() ? `?${params.toString()}` : '';

    const res = await authenticatedFetch(`/api/commerce/sellers/payouts${queryStr}`);
    const body = await parseApiJsonResponse<any>(res, 'Failed to fetch payout requests.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to fetch payout requests.'));
    }
    return body.payouts || [];
  }

  /**
   * Admin-only: reviews and processes a payout request.
   */
  static async reviewPayout(
    payoutId: string,
    action: 'approve' | 'reject' | 'hold',
    reason?: string
  ): Promise<SellerPayoutRequest> {
    const res = await authenticatedFetch(`/api/commerce/admin/payouts/${payoutId}/review`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, reason }),
    });

    const body = await parseApiJsonResponse<any>(res, 'Failed to process payout review.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to process payout review.'));
    }
    return body.payout;
  }

  /**
   * Admin-only: records authoritative provider confirmation or failure for an approved payout.
   */
  static async confirmPayoutProvider(
    payoutId: string,
    params: { success: boolean; providerReference?: string; failureReason?: string }
  ): Promise<SellerPayoutRequest> {
    const res = await authenticatedFetch(`/api/commerce/admin/payouts/${payoutId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });

    const body = await parseApiJsonResponse<any>(res, 'Failed to record provider confirmation.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to record provider confirmation.'));
    }
    return body.payout;
  }

  // --- KYC & Verification ---

  static async getMyKyc(): Promise<{ record: SellerKycRecord | null; history: KycHistoryEvent[] }> {
    const res = await authenticatedFetch('/api/commerce/kyc/me');
    const body = await parseApiJsonResponse<any>(res, 'Failed to load KYC status.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to load KYC status.'));
    }
    return {
      record: body.record || null,
      history: body.history || [],
    };
  }

  static async submitKyc(payload: {
    legalFullName: string;
    shopName: string;
    countryOfRegistration?: string;
    residentialOrBusinessAddress: string;
    phoneNumber?: string;
    profileType?: 'individual' | 'registered_business' | 'enterprise';
    identityDocumentType: IdentityDocumentType;
    identityNumber?: string;
    payoutAccountHolderName?: string;
    privacyNoticeAccepted?: boolean;
  }): Promise<SellerKycRecord> {
    const res = await authenticatedFetch('/api/commerce/kyc/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      idempotentRetry: true,
      body: JSON.stringify(payload),
    });
    const body = await parseApiJsonResponse<any>(res, 'Failed to submit KYC application.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to submit KYC application.'));
    }
    return body.kyc;
  }

  static async uploadKycDocument(
    file: File,
    documentType: IdentityDocumentType,
    documentNumber?: string
  ): Promise<KycDocumentRecord> {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowedMimes.includes(file.type)) {
      throw new Error('Unsupported document format. Allowed: JPEG, PNG, WEBP, or PDF.');
    }
    if (file.size > 5 * 1024 * 1024) {
      throw new Error('Document file exceeds maximum 5 MB upload limit.');
    }

    const base64Data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const commaIdx = result.indexOf(',');
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = () => reject(new Error('Failed to read selected file.'));
      reader.readAsDataURL(file);
    });

    const res = await authenticatedFetch('/api/commerce/kyc/documents', {
      method: 'POST',
      timeoutMs: 45000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        documentType,
        fileName: file.name,
        mimeType: file.type,
        fileBase64: base64Data,
        documentNumber,
      }),
    });
    const body = await parseApiJsonResponse<any>(res, 'Failed to upload KYC document.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to upload KYC document.'));
    }
    return body.document;
  }

  static async getMyDocumentViewUrl(
    sellerId: string,
    docId: string
  ): Promise<{ viewUrl: string; expiresAt: string; fileName: string; mimeType: string }> {
    const res = await authenticatedFetch(
      `/api/commerce/kyc/documents/${encodeURIComponent(sellerId)}/${encodeURIComponent(docId)}/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }
    );
    const body = await parseApiJsonResponse<any>(res, 'Failed to authorize document preview.');
    if (!res.ok || !body.success) {
      throw new Error(extractApiErrorMessage(body, 'Failed to authorize document preview.'));
    }
    return {
      viewUrl: body.viewUrl,
      expiresAt: body.expiresAt,
      fileName: body.fileName,
      mimeType: body.mimeType,
    };
  }
}
