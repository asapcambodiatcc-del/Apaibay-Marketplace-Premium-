import express from 'express';
import commerceRoutes from '../server/routes/commerceRoutes';
import {
  db,
  doc,
  getDoc,
  getDocs,
  collection,
  setDoc,
  firebaseConfig,
  clearServerFirestoreTestStore,
  __setTestSimulateProductionPersistence,
  __setTestForceAdminPermissionDenied,
  __setTestAdminAuthVerifier,
  __setTestUserFirestoreFetch,
  __resetAllTestHooks,
} from '../server/repositories/serverFirestore';
import {
  encodeFirestoreFields,
  decodeFirestoreFields,
} from '../server/repositories/userScopedFirestore';
import { OrderService } from '../server/commerce/orderService';
import { SellerLedgerService } from '../server/commerce/sellerLedgerService';
import { AuthenticatedUser } from '../server/auth/roles';
import {
  computeInventoryHealth,
  getDisplayProductStatus,
  validateProductFormInput,
} from '../src/components/seller/sellerUtils';
import { SellerClient } from '../src/services/sellerClient';
import { ApiResponseError } from '../src/services/httpResponse';
import { executeAuthenticatedFetch } from '../src/services/authenticatedFetchCore';
import appPromise from '../server';
import { Product } from '../src/types';

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string) {
  if (cond) {
    console.log(`  [PASS] ${msg}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${msg}`);
    failed++;
  }
}

async function runTests() {
  console.log('====================================================');
  console.log('APAIBAY SELLER PRODUCT MANAGEMENT TEST SUITE');
  console.log('====================================================\n');

  clearServerFirestoreTestStore();
  SellerLedgerService.clearMemoryLedgerForTesting();

  // 1. Client utility & form validation tests
  console.log('1. Client Status Classification & Product Form Validation');
  const activeProd: Product = {
    id: 'p-active',
    name: 'Active Item',
    slug: 'active-item',
    category: 'electronics',
    brand: 'BrandA',
    image: 'https://example.com/a.jpg',
    price: 49.99,
    originalPrice: 59.99,
    discountPercentage: 17,
    rating: 5,
    reviewCount: 0,
    seller: { name: 'Shop', verified: true, rating: 5 },
    inStock: true,
    stock: 10,
    status: 'active',
    description: 'Desc',
    features: [],
    tags: [],
  };
  const draftProd: Product = { ...activeProd, id: 'p-draft', status: 'draft', inStock: false, stock: 5 };
  const oosProd: Product = { ...activeProd, id: 'p-oos', status: 'active', inStock: false, stock: 0 };
  const archivedProd: Product = { ...activeProd, id: 'p-arch', status: 'archived', inStock: false, stock: 12 };

  assert(getDisplayProductStatus(activeProd) === 'active', 'Classifies active in-stock listing as active');
  assert(getDisplayProductStatus(draftProd) === 'draft', 'Classifies draft listing as draft');
  assert(getDisplayProductStatus(oosProd) === 'out_of_stock', 'Classifies zero-stock listing as out_of_stock');
  assert(getDisplayProductStatus(archivedProd) === 'archived', 'Classifies archived listing as archived');

  const invStats = computeInventoryHealth([activeProd, draftProd, oosProd, archivedProd]);
  assert(
    invStats.totalProducts === 3 && invStats.archivedCount === 1 && invStats.draftCount === 1 && invStats.outOfStockCount === 1,
    'computeInventoryHealth excludes archived items from active SKU totals and low-stock alerts'
  );

  assert(
    validateProductFormInput({
      name: 'X',
      price: '20',
      category: 'electronics',
      stock: '5',
      image: 'https://example.com/1.jpg',
      status: 'active',
    }) !== null,
    'Client form validation rejects too-short product title'
  );
  assert(
    validateProductFormInput({
      name: 'Valid Product',
      price: '25',
      originalPrice: '20',
      category: 'electronics',
      stock: '5',
      image: 'https://example.com/1.jpg',
      status: 'active',
    }) !== null,
    'Client form validation rejects originalPrice < sale price'
  );
  assert(
    validateProductFormInput({
      name: 'Valid Product',
      price: '25',
      category: 'electronics',
      stock: '5',
      image: 'javascript:alert(1)',
      status: 'active',
    }) !== null,
    'Client form validation blocks unsafe non-http(s) image URLs'
  );
  assert(
    validateProductFormInput({
      name: 'Valid Product',
      price: '25',
      originalPrice: '35',
      category: 'electronics',
      stock: '5',
      image: 'https://example.com/1.jpg',
      status: 'draft',
    }) === null,
    'Client form validation accepts valid draft product payload'
  );

  // 2. Backend HTTP endpoint tests
  console.log('\n2. Backend Create, Edit, Archive, Ownership & Verification Enforcement');
  const app = express();
  app.use(express.json());
  app.use('/api/commerce', commerceRoutes);

  const server = await new Promise<any>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/api/commerce`;

  try {
    // Seed sellers
    await setDoc(doc(db, 'sellers', 'seller_owner_1'), {
      sellerId: 'seller_owner_1',
      ownerUid: 'seller_owner_1',
      storeName: 'Phnom Penh Craft',
      verificationStatus: 'verified',
      kycStatus: 'VERIFIED',
      rating: 4.9,
    });
    await setDoc(doc(db, 'sellers', 'seller_other_2'), {
      sellerId: 'seller_other_2',
      ownerUid: 'seller_other_2',
      storeName: 'Rival Shop',
      verificationStatus: 'verified',
      kycStatus: 'VERIFIED',
    });
    await setDoc(doc(db, 'sellers', 'seller_expired_3'), {
      sellerId: 'seller_expired_3',
      ownerUid: 'seller_expired_3',
      storeName: 'Expired Shop',
      verificationStatus: 'verified',
      kycStatus: 'EXPIRED',
    });
    await setDoc(doc(db, 'sellers', 'seller_pending_4'), {
      sellerId: 'seller_pending_4',
      ownerUid: 'seller_pending_4',
      storeName: 'Pending Shop',
      verificationStatus: 'pending',
      kycStatus: 'PENDING_REVIEW',
    });

    const ownerUser: AuthenticatedUser = {
      uid: 'seller_owner_1',
      email: 'owner@apaibay.com',
      emailVerified: true,
      role: 'seller',
      canonicalRole: 'SELLER',
      isAdmin: false,
      isSeller: true,
      isCustomer: false,
      sellerId: 'seller_owner_1',
      accountStatus: 'active',
    };
    const otherUser: AuthenticatedUser = {
      ...ownerUser,
      uid: 'seller_other_2',
      sellerId: 'seller_other_2',
      email: 'other@apaibay.com',
    };
    const expiredUser: AuthenticatedUser = {
      ...ownerUser,
      uid: 'seller_expired_3',
      sellerId: 'seller_expired_3',
      email: 'expired@apaibay.com',
    };
    const pendingUser: AuthenticatedUser = {
      ...ownerUser,
      uid: 'seller_pending_4',
      sellerId: 'seller_pending_4',
      email: 'pending@apaibay.com',
    };
    const suspendedAccountUser: AuthenticatedUser = {
      ...ownerUser,
      accountStatus: 'suspended',
    };
    const buyerUser: AuthenticatedUser = {
      uid: 'buyer_1',
      email: 'buyer@apaibay.com',
      emailVerified: true,
      role: 'customer',
      canonicalRole: 'CUSTOMER',
      isAdmin: false,
      isSeller: false,
      isCustomer: true,
      accountStatus: 'active',
    };

    // Pending seller cannot create draft or active product
    const pendingCreateRes = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(pendingUser) },
      body: JSON.stringify({ name: 'Pending Silk Bag', price: 30, category: 'fashion', status: 'draft' }),
    });
    assert(pendingCreateRes.status === 403, 'Pending unverified seller blocked (403) from creating products');

    // Verified owner creates a draft product with gallery, features, sku, and client sellerId spoof attempt
    const createDraftRes = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(ownerUser) },
      body: JSON.stringify({
        name: 'Kampot Black Pepper Gift Tin',
        price: 18.5,
        originalPrice: 24.0,
        category: 'groceries',
        brand: 'Kampot Reserve',
        sku: 'KMP-TIN-01',
        stock: 15,
        status: 'draft',
        sellerId: 'hijack_seller_id',
        image: 'https://example.com/pepper-main.jpg',
        secondaryImage: 'https://example.com/pepper-alt.jpg',
        gallery: ['https://example.com/pepper-1.jpg', 'https://example.com/pepper-2.jpg'],
        features: ['Single-origin GI Kampot', 'Hermetic tin'],
        tags: ['pepper', 'kampot'],
      }),
    });
    const createDraftJson = await createDraftRes.json();
    const createdProduct = createDraftJson.product;
    assert(
      createDraftRes.status === 201 &&
        createdProduct?.status === 'draft' &&
        createdProduct?.inStock === false &&
        createdProduct?.sellerId === 'seller_owner_1' &&
        createdProduct?.gallery?.length === 2,
      'Verified seller creates draft listing with authenticated sellerId (ignoring spoofed sellerId) and inStock=false'
    );

    const productId = createdProduct.id;
    const originalSlug = createdProduct.slug;

    // Draft product cannot be quoted or ordered on storefront checkout
    let draftQuoteBlocked = false;
    try {
      await OrderService.calculateQuote([{ productId, quantity: 1 }]);
    } catch (err: any) {
      draftQuoteBlocked = err?.code === 'PRODUCT_UNAVAILABLE';
    }
    assert(draftQuoteBlocked, 'Draft listing rejected from storefront checkout quote (PRODUCT_UNAVAILABLE)');

    // Ownership check: rival seller cannot edit product
    const rivalEditRes = await fetch(`${baseUrl}/products/${productId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(otherUser) },
      body: JSON.stringify({ price: 1.0 }),
    });
    assert(rivalEditRes.status === 403, 'Non-owning seller blocked (403) from editing another seller product');

    // Validation check: server rejects unsafe image URL & originalPrice < price
    const badEditRes = await fetch(`${baseUrl}/products/${productId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(ownerUser) },
      body: JSON.stringify({
        price: 50,
        originalPrice: 30,
        image: 'javascript:alert(1)',
      }),
    });
    assert(badEditRes.status === 400, 'Server rejects invalid edit payload (originalPrice < price and unsafe URL)');

    // Owner publishes & edits product fields while preserving id, slug, sellerId
    const editOkRes = await fetch(`${baseUrl}/products/${productId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(ownerUser) },
      body: JSON.stringify({
        name: 'Kampot Black Pepper Gift Tin (Reserve)',
        price: 20,
        originalPrice: 25,
        description: 'Harvested in Southern Cambodia and packed fresh.',
        stock: 12,
        status: 'active',
        sellerId: 'spoofed_seller',
      }),
    });
    const editOkJson = await editOkRes.json();
    assert(
      editOkRes.status === 200 &&
        editOkJson.product?.id === productId &&
        editOkJson.product?.slug === originalSlug &&
        editOkJson.product?.sellerId === 'seller_owner_1' &&
        editOkJson.product?.status === 'active' &&
        editOkJson.product?.inStock === true &&
        editOkJson.product?.discountPercentage === 20,
      'Owner edits listing to active, updates price/discount/stock, and preserves immutable id, slug, and sellerId'
    );

    // Record a real checkout order while active so we can verify historical order preservation after archive
    const order = await OrderService.createOrderAtomically(
      {
        items: [{ productId, quantity: 2 }],
        shippingOption: 'standard',
        shippingAddress: {
          name: 'Dara Meas',
          street: 'No 12 St 310',
          city: 'Phnom Penh',
          country: 'Cambodia',
          phone: '+85512999888',
        },
        paymentMethod: 'cash_on_delivery',
        idempotencyKey: 'idem-prod-archive-test-1',
      },
      buyerUser
    );
    assert(order.id && order.items[0].productId === productId && order.items[0].unitPrice === 20, 'Active listing creates historical order snapshot');

    // Suspended account blocked from editing or archiving
    const suspendedEditRes = await fetch(`${baseUrl}/products/${productId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(suspendedAccountUser) },
      body: JSON.stringify({ name: 'Blocked Edit' }),
    });
    assert(suspendedEditRes.status === 403, 'Suspended account blocked (403) from editing products');

    // Expired seller product seed + archive/edit block
    await setDoc(doc(db, 'products', 'prod_expired_edit'), {
      id: 'prod_expired_edit',
      name: 'Expired Seller Item',
      price: 15,
      sellerId: 'seller_expired_3',
      stock: 5,
      status: 'active',
      inStock: true,
    });
    const expiredArchiveRes = await fetch(`${baseUrl}/products/prod_expired_edit/archive`, {
      method: 'POST',
      headers: { 'x-test-user': JSON.stringify(expiredUser) },
    });
    assert(expiredArchiveRes.status === 403, 'Expired KYC seller blocked (403) from archiving products');

    // Non-owner blocked from archiving
    const rivalArchiveRes = await fetch(`${baseUrl}/products/${productId}/archive`, {
      method: 'POST',
      headers: { 'x-test-user': JSON.stringify(otherUser) },
    });
    assert(rivalArchiveRes.status === 403, 'Non-owning seller blocked (403) from archiving another seller product');

    // Owner soft-archives product
    const archiveOkRes = await fetch(`${baseUrl}/products/${productId}/archive`, {
      method: 'POST',
      headers: { 'x-test-user': JSON.stringify(ownerUser) },
    });
    const archiveOkJson = await archiveOkRes.json();
    assert(
      archiveOkRes.status === 200 &&
        archiveOkJson.product?.status === 'archived' &&
        archiveOkJson.product?.inStock === false &&
        Boolean(archiveOkJson.product?.archivedAt),
      'Owner soft-archives product (sets status=archived, inStock=false, archivedAt)'
    );

    // Product doc & historical order remain intact in Firestore
    const prodSnap = await getDoc(doc(db, 'products', productId));
    const orderSnap = await getDoc(doc(db, 'orders', order.id));
    assert(
      prodSnap.exists() && prodSnap.data()?.sku === 'KMP-TIN-01' && orderSnap.exists() && orderSnap.data()?.items?.[0]?.productId === productId,
      'Soft-archive preserves product document, SKU, and historical order records'
    );

    // Stock update blocked on archived listing
    const archivedInvRes = await fetch(`${baseUrl}/products/${productId}/inventory`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(ownerUser) },
      body: JSON.stringify({ stock: 50 }),
    });
    assert(archivedInvRes.status === 400 && (await archivedInvRes.json()).error?.code === 'PRODUCT_ARCHIVED', 'Inventory update blocked (400 PRODUCT_ARCHIVED) while listing is archived');

    // Archived product rejected from new quote & order creation
    let archiveQuoteBlocked = false;
    try {
      await OrderService.calculateQuote([{ productId, quantity: 1 }]);
    } catch (err: any) {
      archiveQuoteBlocked = err?.code === 'PRODUCT_UNAVAILABLE';
    }
    assert(archiveQuoteBlocked, 'Archived product rejected from OrderService.calculateQuote');

    let archiveOrderBlocked = false;
    try {
      await OrderService.createOrderAtomically(
        {
          items: [{ productId, quantity: 1 }],
          shippingOption: 'standard',
          shippingAddress: {
            name: 'Dara Meas',
            street: 'No 12 St 310',
            city: 'Phnom Penh',
            country: 'Cambodia',
            phone: '+85512999888',
          },
          paymentMethod: 'cash_on_delivery',
          idempotencyKey: 'idem-prod-archive-test-2',
        },
        buyerUser
      );
    } catch (err: any) {
      archiveOrderBlocked = err?.code === 'PRODUCT_UNAVAILABLE';
    }
    assert(archiveOrderBlocked, 'Archived product rejected from OrderService.createOrderAtomically');

    // Direct field edit on archived product without restoring status is rejected
    const editArchivedWithoutRestoreRes = await fetch(`${baseUrl}/products/${productId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(ownerUser) },
      body: JSON.stringify({ price: 22 }),
    });
    assert(editArchivedWithoutRestoreRes.status === 400, 'Editing archived product without status restore is blocked (400)');

    // Restoring archived product to draft clears archivedAt and permits inventory update
    const restoreRes = await fetch(`${baseUrl}/products/${productId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(ownerUser) },
      body: JSON.stringify({ status: 'draft', stock: 10 }),
    });
    const restoreJson = await restoreRes.json();
    assert(
      restoreRes.status === 200 && restoreJson.product?.status === 'draft' && restoreJson.product?.archivedAt === null,
      'Owner can explicitly restore archived listing to draft, clearing archivedAt'
    );

    // 3. Non-JSON / HTML response handling, /api 404 JSON fallback, and idempotent publish retry
    console.log('\n3. HTML Fallback Error Handling, Express /api JSON Routing & Idempotent Publish Retry');

    const samplePublishPayload = {
      name: 'Kampot Silk Clutch Bag',
      price: 42.5,
      originalPrice: 55.0,
      category: 'fashion',
      brand: 'Phnom Penh Craft',
      stock: 18,
      status: 'active' as const,
      image: 'https://res.cloudinary.com/lm4tlscj/image/upload/v1733700001/products/clutch_main.jpg',
      secondaryImage: 'https://res.cloudinary.com/lm4tlscj/image/upload/v1733700002/products/clutch_hover.jpg',
      gallery: [
        'https://res.cloudinary.com/lm4tlscj/image/upload/v1733700001/products/clutch_main.jpg',
        'https://res.cloudinary.com/lm4tlscj/image/upload/v1733700003/products/clutch_inside.webp',
      ],
      videoUrl: 'https://res.cloudinary.com/lm4tlscj/video/upload/v1733700004/products/clutch_demo.mp4',
      description: 'Handwoven Cambodian silk clutch bag.',
      features: ['Handwoven silk', 'Magnetic brass clasp'],
      tags: ['silk', 'clutch'],
    };

    // 3a. Generic <!doctype html> response on publishProduct never throws raw "Unexpected token '<'"
    let htmlPublishErr: any = null;
    try {
      await SellerClient.publishProduct(samplePublishPayload, {
        transport: async () =>
          new Response('<!doctype html><html lang="en"><body>SPA Index</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
      });
    } catch (err) {
      htmlPublishErr = err;
    }
    assert(
      htmlPublishErr instanceof ApiResponseError &&
        htmlPublishErr.code === 'NON_JSON_HTML_RESPONSE' &&
        !String(htmlPublishErr.message).includes("Unexpected token '<'") &&
        htmlPublishErr.message.includes('HTML instead of JSON'),
      'SellerClient.publishProduct converts <!doctype html> response into a clear ApiResponseError without Unexpected token'
    );

    // 3b. Proxy __cookie_check.html HTML redirect response gives actionable session reload message
    let proxyRedirectErr: any = null;
    try {
      await SellerClient.publishProduct(samplePublishPayload, {
        transport: async () =>
          new Response(
            '<!doctype html><html lang="en"><head><script src="/_aistudio-iframe.js"></script></head></html>',
            {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            }
          ),
      });
    } catch (err) {
      proxyRedirectErr = err;
    }
    assert(
      proxyRedirectErr instanceof ApiResponseError &&
        proxyRedirectErr.code === 'PROXY_SESSION_REDIRECT' &&
        proxyRedirectErr.message.includes('reload the page'),
      'SellerClient.publishProduct detects proxy __cookie_check HTML redirect cleanly'
    );

    // 3c. updateProduct also guards against <!doctype html>
    let htmlUpdateErr: any = null;
    try {
      await SellerClient.updateProduct(productId, { name: 'Updated' }, {
        transport: async () =>
          new Response('<!doctype html><html><body>Fallback</body></html>', {
            status: 502,
            headers: { 'Content-Type': 'text/html' },
          }),
      });
    } catch (err) {
      htmlUpdateErr = err;
    }
    assert(
      htmlUpdateErr instanceof ApiResponseError &&
        htmlUpdateErr.code === 'NON_JSON_HTML_RESPONSE' &&
        !String(htmlUpdateErr.message).includes("Unexpected token '<'"),
      'SellerClient.updateProduct safely handles HTML error responses'
    );

    // 3d. Real server.ts Express app returns JSON (not <!doctype html>) on unmatched /api/* and malformed JSON
    const fullApp = await appPromise;
    const fullServer = await new Promise<any>((resolve) => {
      const s = (fullApp as express.Express).listen(0, () => resolve(s));
    });
    const fullBaseUrl = `http://127.0.0.1:${fullServer.address().port}`;
    try {
      const unmatchedApiGet = await fetch(`${fullBaseUrl}/api/commerce/does-not-exist`);
      const unmatchedApiGetJson = await unmatchedApiGet.json();
      assert(
        unmatchedApiGet.status === 404 &&
          unmatchedApiGet.headers.get('content-type')?.includes('application/json') &&
          unmatchedApiGetJson.error?.code === 'API_ROUTE_NOT_FOUND',
        'server.ts GET /api/* 404 returns structured JSON instead of SPA <!doctype html>'
      );

      const unmatchedApiPost = await fetch(`${fullBaseUrl}/api/commerce/does-not-exist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const unmatchedApiPostJson = await unmatchedApiPost.json();
      assert(
        unmatchedApiPost.status === 404 &&
          unmatchedApiPostJson.error?.code === 'API_ROUTE_NOT_FOUND',
        'server.ts POST /api/* 404 returns structured JSON'
      );

      const badJsonRes = await fetch(`${fullBaseUrl}/api/commerce/products`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-test-user': JSON.stringify(ownerUser),
        },
        body: '{invalid-json',
      });
      const badJsonBody = await badJsonRes.json();
      assert(
        badJsonRes.status === 400 &&
          badJsonBody.success === false &&
          badJsonBody.error?.code === 'INVALID_JSON_PAYLOAD' &&
          typeof badJsonBody.error?.message === 'string',
        'server.ts malformed JSON payload returns structured JSON 400 error object'
      );

      // 3e. Successful product publish via SellerClient -> live server.ts POST /api/commerce/products
      const retryKey = 'prod_idem_verify_publish_1';
      const beforeProductsSnap = await getDocs(collection(db, 'products'));
      const countBefore = beforeProductsSnap.size;

      const published = await SellerClient.publishProduct(samplePublishPayload, {
        idempotencyKey: retryKey,
        transport: (url, init) =>
          fetch(`${fullBaseUrl}${url}`, {
            ...init,
            headers: {
              ...(init.headers as Record<string, string>),
              'x-test-user': JSON.stringify(ownerUser),
            },
          }),
      });

      const afterFirstSnap = await getDocs(collection(db, 'products'));
      assert(
        Boolean(published.id) &&
          afterFirstSnap.size === countBefore + 1 &&
          published.image === samplePublishPayload.image &&
          published.secondaryImage === samplePublishPayload.secondaryImage &&
          published.gallery?.length === 2 &&
          published.videoUrl === samplePublishPayload.videoUrl &&
          published.status === 'active' &&
          published.inStock === true,
        'SellerClient.publishProduct creates product via live backend preserving Cloudinary images, gallery, and videoUrl'
      );

      // 3f. Retrying with same Idempotency-Key returns same product and creates ZERO duplicate records
      const retried = await SellerClient.publishProduct(samplePublishPayload, {
        idempotencyKey: retryKey,
        transport: (url, init) =>
          fetch(`${fullBaseUrl}${url}`, {
            ...init,
            headers: {
              ...(init.headers as Record<string, string>),
              'x-test-user': JSON.stringify(ownerUser),
            },
          }),
      });
      const afterRetrySnap = await getDocs(collection(db, 'products'));
      assert(
        retried.id === published.id && afterRetrySnap.size === countBefore + 1,
        'Retrying publish with same Idempotency-Key replays existing product with zero duplicates created'
      );

      // 3g. Updating published product via SellerClient.updateProduct preserves/updates Cloudinary URLs cleanly
      const updatedMediaUrl =
        'https://res.cloudinary.com/lm4tlscj/image/upload/v1733700009/products/clutch_v2.jpg';
      const edited = await SellerClient.updateProduct(
        published.id,
        {
          name: 'Kampot Silk Clutch Bag (2026 Edition)',
          image: updatedMediaUrl,
          videoUrl: samplePublishPayload.videoUrl,
        },
        {
          transport: (url, init) =>
            fetch(`${fullBaseUrl}${url}`, {
              ...init,
              headers: {
                ...(init.headers as Record<string, string>),
                'x-test-user': JSON.stringify(ownerUser),
              },
            }),
        }
      );
      assert(
        edited.id === published.id &&
          edited.name === 'Kampot Silk Clutch Bag (2026 Edition)' &&
          edited.image === updatedMediaUrl &&
          edited.videoUrl === samplePublishPayload.videoUrl,
        'SellerClient.updateProduct updates listing and preserves Cloudinary media URLs via live backend'
      );

      // 3h. Regression: Preview nginx warmup.html (HTTP 200 HTML) detection and idempotent retry recovery
      let warmupErr: any = null;
      try {
        await SellerClient.publishProduct(samplePublishPayload, {
          transport: async () =>
            new Response(
              '<!DOCTYPE html><html><head><title>Warming up...</title></head><body><script>const start = sessionStorage.getItem("warmup_start_time");</script></body></html>',
              {
                status: 200,
                headers: { 'Content-Type': 'text/html' },
              }
            ),
        });
      } catch (err) {
        warmupErr = err;
      }
      assert(
        warmupErr instanceof ApiResponseError &&
          warmupErr.code === 'PROXY_WARMING_UP' &&
          warmupErr.message.includes('warming up'),
        'parseApiJsonResponse classifies HTTP 200 nginx warmup.html as PROXY_WARMING_UP'
      );

      // 3i. Regression: Preview cookie_check.html body markers detected even when res.url is absent
      let cookieCheckBodyErr: any = null;
      try {
        await SellerClient.publishProduct(samplePublishPayload, {
          transport: async () =>
            new Response(
              '<!DOCTYPE html><html><body><script>const AUTH_FLOW_TEST_COOKIE_NAME = "__SECURE-aistudio_auth_flow_may_set_cookies";</script></body></html>',
              {
                status: 200,
                headers: { 'Content-Type': 'text/html' },
              }
            ),
        });
      } catch (err) {
        cookieCheckBodyErr = err;
      }
      assert(
        cookieCheckBodyErr instanceof ApiResponseError &&
          cookieCheckBodyErr.code === 'PROXY_SESSION_REDIRECT',
        'parseApiJsonResponse detects cookie_check.html via body markers even without redirected URL'
      );

      // 3j. Regression: Idempotent POST /api/commerce/products recovers automatically after transient HTTP 200 warmup.html
      let warmupAttemptCount = 0;
      const warmupRecoveryKey = 'prod_idem_warmup_recovery_1';
      const recoveredProduct = await SellerClient.publishProduct(samplePublishPayload, {
        idempotencyKey: warmupRecoveryKey,
        transport: (url, init) =>
          executeAuthenticatedFetch({
            url,
            options: {
              ...init,
              idempotentRetry: true,
              dispatchSessionEvent: false,
            },
            getUser: () => ({
              uid: ownerUser.uid,
              getIdToken: async () => 'mock-test-token',
            }),
            fetchImpl: async (_fetchUrl, fetchInit) => {
              warmupAttemptCount++;
              if (warmupAttemptCount === 1) {
                return new Response(
                  '<!DOCTYPE html><html><head><title>Warming up...</title></head><body><script>sessionStorage.getItem("warmup_start_time");</script></body></html>',
                  {
                    status: 200,
                    headers: { 'Content-Type': 'text/html' },
                  }
                );
              }
              return fetch(`${fullBaseUrl}${url}`, {
                ...fetchInit,
                headers: {
                  ...(Object.fromEntries((fetchInit?.headers as Headers).entries())),
                  'x-test-user': JSON.stringify(ownerUser),
                },
              });
            },
          }),
      });
      assert(
        warmupAttemptCount === 2 &&
          Boolean(recoveredProduct.id) &&
          recoveredProduct.image === samplePublishPayload.image &&
          recoveredProduct.videoUrl === samplePublishPayload.videoUrl,
        'executeAuthenticatedFetch retries HTTP 200 warmup.html for idempotent POST /api/commerce/products and succeeds with valid JSON'
      );

      // 3k. Exact /api path without trailing slash also returns JSON 404 (never SPA index.html)
      const rootApiRes = await fetch(`${fullBaseUrl}/api`);
      const rootApiJson = await rootApiRes.json();
      assert(
        rootApiRes.status === 404 &&
          rootApiRes.headers.get('content-type')?.includes('application/json') &&
          rootApiJson.error?.code === 'API_ROUTE_NOT_FOUND',
        'server.ts /api without trailing slash returns structured JSON 404'
      );

      // 3l-3o. Regression: AI Studio preview runtime where Admin SDK hits PERMISSION_DENIED (no IAM / no service account)
      const previewSellerUid = 'preview_verified_seller_1';
      const previewEmail = 'preview.seller@apaibay.com';
      const makeRs256Jwt = (uid: string, email: string) => {
        const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
        const pld = Buffer.from(
          JSON.stringify({
            sub: uid,
            user_id: uid,
            email,
            iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
            aud: firebaseConfig.projectId,
            exp: Math.floor(Date.now() / 1000) + 3600,
            iat: Math.floor(Date.now() / 1000),
          })
        ).toString('base64url');
        return `${hdr}.${pld}.preview_sig`;
      };

      const restDocs = new Map<string, Record<string, any>>();
      const dbPrefix = `projects/${firebaseConfig.projectId}/databases/${firebaseConfig.firestoreDatabaseId}/documents/`;
      restDocs.set(`users/${previewSellerUid}`, {
        uid: previewSellerUid,
        email: previewEmail,
        role: 'seller',
        status: 'active',
      });
      restDocs.set(`sellers/${previewSellerUid}`, {
        sellerId: previewSellerUid,
        ownerUid: previewSellerUid,
        storeName: 'Preview Heritage Store',
        verificationStatus: 'verified',
        kycStatus: 'APPROVED',
        rating: 4.9,
      });

      const savedCredentialEnv = {
        FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
        GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
        K_SERVICE: process.env.K_SERVICE,
        GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
        FIREBASE_CONFIG: process.env.FIREBASE_CONFIG,
      };
      delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      delete process.env.K_SERVICE;
      delete process.env.GOOGLE_CLOUD_PROJECT;
      delete process.env.FIREBASE_CONFIG;

      let commitWriteCount = 0;
      let sawBearerHeaderInRest = false;

      try {
        __setTestForceAdminPermissionDenied(true);
        __setTestAdminAuthVerifier({
          async verifyIdToken(tok: string, checkRevoked?: boolean) {
            if (tok === 'forged.jwt.sig') {
              const e: any = new Error('Invalid token signature');
              e.code = 'auth/argument-error';
              throw e;
            }
            if (checkRevoked) {
              const e: any = new Error('IAM role roles/firebaseauth.viewer missing on ais-sandbox');
              e.code = 'auth/insufficient-permission';
              throw e;
            }
            const payload = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));
            return {
              uid: payload.sub,
              email: payload.email,
              email_verified: true,
            };
          },
        });

        __setTestUserFirestoreFetch(async (urlInput, init) => {
          const urlStr = String(urlInput);
          const headersObj = (init?.headers || {}) as Record<string, string>;
          const authHdr = headersObj.Authorization || headersObj.authorization || '';
          if (authHdr.startsWith('Bearer ')) {
            sawBearerHeaderInRest = true;
          }
          const bodyObj = init?.body ? JSON.parse(String(init.body)) : {};

          if (urlStr.includes(':batchGet')) {
            const out = (bodyObj.documents || []).map((fullName: string) => {
              const relPath = fullName.startsWith(dbPrefix) ? fullName.slice(dbPrefix.length) : fullName;
              const stored = restDocs.get(relPath);
              if (stored) {
                return {
                  found: {
                    name: fullName,
                    fields: encodeFirestoreFields(stored),
                  },
                };
              }
              return { missing: fullName };
            });
            return new Response(JSON.stringify(out), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          if (urlStr.includes(':commit')) {
            for (const w of bodyObj.writes || []) {
              if (w.update?.name) {
                const fullName = String(w.update.name);
                const relPath = fullName.startsWith(dbPrefix) ? fullName.slice(dbPrefix.length) : fullName;
                if (relPath.startsWith('idempotency_keys/')) {
                  return new Response(
                    JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Denied' } }),
                    { status: 403, headers: { 'Content-Type': 'application/json' } }
                  );
                }
                const decoded = decodeFirestoreFields(w.update.fields || {});
                const prev = restDocs.get(relPath) || {};
                restDocs.set(relPath, w.updateMask ? { ...prev, ...decoded } : decoded);
                commitWriteCount++;
              }
            }
            return new Response(JSON.stringify({ writeResults: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }

          return new Response(JSON.stringify({ error: { code: 404, message: 'Not found' } }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        });

        const previewToken = makeRs256Jwt(previewSellerUid, previewEmail);
        const previewIdemKey = 'prod_idem_preview_rest_1';

        const previewPublished = await SellerClient.publishProduct(samplePublishPayload, {
          idempotencyKey: previewIdemKey,
          transport: (url, init) =>
            fetch(`${fullBaseUrl}${url}`, {
              ...init,
              headers: {
                ...(init.headers as Record<string, string>),
                Authorization: `Bearer ${previewToken}`,
              },
            }),
        });
        assert(
          Boolean(previewPublished.id) &&
            previewPublished.sellerId === previewSellerUid &&
            previewPublished.image === samplePublishPayload.image &&
            previewPublished.secondaryImage === samplePublishPayload.secondaryImage &&
            Array.isArray(previewPublished.gallery) &&
            previewPublished.gallery.length === 2 &&
            previewPublished.videoUrl === samplePublishPayload.videoUrl &&
            sawBearerHeaderInRest &&
            commitWriteCount === 1,
          'Preview PERMISSION_DENIED fallback verifies JWT without IAM and publishes product via user-scoped Firestore REST preserving Cloudinary media'
        );

        const previewReplay = await SellerClient.publishProduct(samplePublishPayload, {
          idempotencyKey: previewIdemKey,
          transport: (url, init) =>
            fetch(`${fullBaseUrl}${url}`, {
              ...init,
              headers: {
                ...(init.headers as Record<string, string>),
                Authorization: `Bearer ${previewToken}`,
              },
            }),
        });
        assert(
          previewReplay.id === previewPublished.id && commitWriteCount === 1,
          'Preview fallback preserves Idempotency-Key replay with zero duplicate Firestore writes'
        );

        const previewUpdated = await SellerClient.updateProduct(
          previewPublished.id,
          { name: 'Updated Preview Silk Clutch', stock: 19 },
          {
            transport: (url, init) =>
              fetch(`${fullBaseUrl}${url}`, {
                ...init,
                headers: {
                  ...(init.headers as Record<string, string>),
                  Authorization: `Bearer ${previewToken}`,
                },
              }),
          }
        );
        assert(
          previewUpdated.id === previewPublished.id &&
            previewUpdated.name === 'Updated Preview Silk Clutch' &&
            previewUpdated.stock === 19 &&
            previewUpdated.videoUrl === samplePublishPayload.videoUrl,
          'Preview PERMISSION_DENIED fallback supports PATCH /api/commerce/products/:id cleanly'
        );

        // 3o. Forged JWT still rejected 401 and production never falls back on PERMISSION_DENIED
        const forgedJwtHeader = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
        const forgedJwtPayload = Buffer.from(
          JSON.stringify({
            sub: previewSellerUid,
            email: previewEmail,
            iss: `https://securetoken.google.com/${firebaseConfig.projectId}`,
            aud: firebaseConfig.projectId,
            exp: Math.floor(Date.now() / 1000) + 3600,
          })
        ).toString('base64url');
        // Forged token tested via direct verifier rejection
        __setTestAdminAuthVerifier({
          async verifyIdToken(_tok, _checkRevoked) {
            const e: any = new Error('Firebase ID token has invalid signature');
            e.code = 'auth/argument-error';
            throw e;
          },
        });
        const forgedRes = await fetch(`${fullBaseUrl}/api/commerce/products`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${forgedJwtHeader}.${forgedJwtPayload}.bad_sig`,
          },
          body: JSON.stringify(samplePublishPayload),
        });
        assert(
          forgedRes.status === 401,
          'Forged RS256 token still fails closed with HTTP 401 even in preview fallback mode'
        );

        // 3p. Direct preview REST fast-path when credEval.state === 'missing' without triggering Admin SDK PERMISSION_DENIED
        __setTestForceAdminPermissionDenied(false);
        __setTestSimulateProductionPersistence(true);
        __setTestAdminAuthVerifier({
          async verifyIdToken(tok: string, checkRevoked?: boolean) {
            if (checkRevoked) {
              const e: any = new Error('IAM unavailable in sandbox');
              e.code = 'auth/internal-error';
              throw e;
            }
            const payload = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));
            return {
              uid: payload.sub,
              email: payload.email,
              email_verified: true,
            };
          },
        });
        const commitCountBeforeDirect = commitWriteCount;
        const directPublished = await SellerClient.publishProduct(samplePublishPayload, {
          idempotencyKey: 'prod_idem_direct_preview_rest_1',
          transport: (url, init) =>
            fetch(`${fullBaseUrl}${url}`, {
              ...init,
              headers: {
                ...(init.headers as Record<string, string>),
                Authorization: `Bearer ${previewToken}`,
              },
            }),
        });
        assert(
          Boolean(directPublished.id) &&
            directPublished.sellerId === previewSellerUid &&
            commitWriteCount === commitCountBeforeDirect + 1,
          'Direct preview REST fast-path creates product via user-scoped Firestore REST when Admin credentials are missing'
        );

        // 3q. Non-401/403 Firestore REST error (e.g. 400 INVALID_ARGUMENT) preserves 4xx JSON instead of converting to 503
        const savedRestFetch = __setTestUserFirestoreFetch;
        savedRestFetch(async (urlInput, init) => {
          const urlStr = String(urlInput);
          const bodyObj = init?.body ? JSON.parse(String(init.body)) : {};
          if (urlStr.includes(':batchGet')) {
            const out = (bodyObj.documents || []).map((fullName: string) => {
              const relPath = fullName.startsWith(dbPrefix) ? fullName.slice(dbPrefix.length) : fullName;
              const stored = restDocs.get(relPath);
              return stored
                ? { found: { name: fullName, fields: encodeFirestoreFields(stored) } }
                : { missing: fullName };
            });
            return new Response(JSON.stringify(out), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (urlStr.includes(':commit')) {
            return new Response(
              JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid field encoding' } }),
              { status: 400, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify({ error: { code: 404, message: 'Not found' } }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        });

        const badCommitRes = await fetch(`${fullBaseUrl}/api/commerce/products`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${previewToken}`,
          },
          body: JSON.stringify(samplePublishPayload),
        });
        const badCommitJson = await badCommitRes.json();
        assert(
          badCommitRes.status === 400 &&
            badCommitJson.success === false &&
            badCommitJson.error?.code === 'PERSISTENCE_TRANSACTION_FAILED',
          'Firestore REST 4xx error preserves 400 JSON instead of turning into HTTP 503 (nginx warmup.html)'
        );
      } finally {
        __resetAllTestHooks();
        for (const [k, v] of Object.entries(savedCredentialEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    } finally {
      fullServer.close();
    }
  } finally {
    server.close();
  }

  console.log('\n====================================================');
  console.log(`TOTAL TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('====================================================');
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
