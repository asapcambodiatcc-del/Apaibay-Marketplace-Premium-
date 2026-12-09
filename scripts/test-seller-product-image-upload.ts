import fs from 'fs';
import path from 'path';
import express from 'express';
import commerceRoutes from '../server/routes/commerceRoutes';
import {
  db,
  doc,
  setDoc,
  clearServerFirestoreTestStore,
} from '../server/repositories/serverFirestore';
import { AuthenticatedUser } from '../server/auth/roles';
import { validateProductFormInput } from '../src/components/seller/sellerUtils';
import {
  MAX_PRODUCT_IMAGE_BYTES,
  PRODUCT_IMAGE_ACCEPT_ATTRIBUTE,
  ProductImageFileLike,
  resolveCloudinaryUploadConfig,
  uploadProductImageToCloudinary,
  validateProductImageFile,
} from '../src/services/productImageUploadService';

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

function makeMockImageFile(
  name: string,
  type: string,
  headerBytes: number[],
  sizeOverride?: number
): ProductImageFileLike {
  const uint8 = new Uint8Array(Math.max(16, headerBytes.length));
  uint8.set(headerBytes, 0);
  const actualSize = sizeOverride ?? uint8.byteLength;
  return {
    name,
    type,
    size: actualSize,
    slice: (start = 0, end = uint8.byteLength) =>
      ({
        arrayBuffer: async () => uint8.slice(start, end).buffer,
      } as unknown as Blob),
    arrayBuffer: async () => uint8.buffer,
  };
}

const JPEG_HEADER = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46];
const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBP_HEADER = [
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, // WEBP
];

async function runTests() {
  console.log('====================================================');
  console.log('APAIBAY SELLER PRODUCT IMAGE UPLOAD TEST SUITE');
  console.log('====================================================\n');

  // 1. Optional Cloudinary configuration gating
  console.log('1. Optional Cloudinary Configuration Gating');
  const emptyCfg = resolveCloudinaryUploadConfig({});
  assert(!emptyCfg.configured && emptyCfg.uploadEndpoint === '', 'Unconfigured env disables upload gracefully');

  const partialCfg = resolveCloudinaryUploadConfig({ VITE_CLOUDINARY_CLOUD_NAME: 'demo-cloud' });
  assert(!partialCfg.configured, 'Partial config (missing preset) keeps upload disabled');

  const injectionCfg = resolveCloudinaryUploadConfig({
    VITE_CLOUDINARY_CLOUD_NAME: '../evil',
    VITE_CLOUDINARY_UPLOAD_PRESET: 'preset_1',
  });
  assert(!injectionCfg.configured, 'Rejects unsafe path characters in cloud name');

  const validEnv = {
    VITE_CLOUDINARY_CLOUD_NAME: 'apaibay-media-demo',
    VITE_CLOUDINARY_UPLOAD_PRESET: 'apaibay_unsigned_products',
  };
  const activeCfg = resolveCloudinaryUploadConfig(validEnv);
  assert(
    activeCfg.configured &&
      activeCfg.uploadEndpoint === 'https://api.cloudinary.com/v1_1/apaibay-media-demo/image/upload',
    'Valid Cloudinary env resolves safe HTTPS unsigned upload endpoint'
  );

  // Attempting upload when unconfigured must fail before calling transport
  let transportCalledWhenUnconfigured = false;
  let unconfiguredErrCode = '';
  try {
    await uploadProductImageToCloudinary(
      makeMockImageFile('phone-photo.jpg', 'image/jpeg', JPEG_HEADER),
      {
        env: {},
        transport: async () => {
          transportCalledWhenUnconfigured = true;
          return { status: 200, body: {} };
        },
      }
    );
  } catch (err: any) {
    unconfiguredErrCode = err?.code || '';
  }
  assert(
    !transportCalledWhenUnconfigured && unconfiguredErrCode === 'CLOUDINARY_NOT_CONFIGURED',
    'Blocked upload attempt when Cloudinary env is missing without making network requests'
  );

  // 2. File type, extension, magic-byte, and size validation
  console.log('\n2. File Type, Extension, Magic Bytes & 10 MB Limit Validation');
  assert(
    (await validateProductImageFile(makeMockImageFile('android_cam.jpg', 'image/jpeg', JPEG_HEADER))).valid,
    'Accepts valid JPG image'
  );
  assert(
    (await validateProductImageFile(makeMockImageFile('studio.JPEG', 'image/jpeg', JPEG_HEADER))).valid,
    'Accepts uppercase .JPEG image'
  );
  assert(
    (await validateProductImageFile(makeMockImageFile('cutout.png', 'image/png', PNG_HEADER))).valid,
    'Accepts valid PNG image'
  );
  assert(
    (await validateProductImageFile(makeMockImageFile('hero.webp', 'image/webp', WEBP_HEADER))).valid,
    'Accepts valid WebP image'
  );
  assert(
    (
      await validateProductImageFile(
        makeMockImageFile('exact10mb.jpg', 'image/jpeg', JPEG_HEADER, MAX_PRODUCT_IMAGE_BYTES)
      )
    ).valid,
    'Accepts image at exact 10 MB boundary'
  );

  const oversized = await validateProductImageFile(
    makeMockImageFile('too-big.jpg', 'image/jpeg', JPEG_HEADER, MAX_PRODUCT_IMAGE_BYTES + 1)
  );
  assert(!oversized.valid && oversized.code === 'FILE_TOO_LARGE', 'Rejects image exceeding 10 MB limit');

  const emptyFile = await validateProductImageFile(
    makeMockImageFile('empty.jpg', 'image/jpeg', JPEG_HEADER, 0)
  );
  assert(!emptyFile.valid && emptyFile.code === 'INVALID_FILE_SIZE', 'Rejects 0-byte empty image');

  const svgExt = await validateProductImageFile(
    makeMockImageFile('vector.svg', 'image/svg+xml', [0x3c, 0x73, 0x76, 0x67])
  );
  assert(!svgExt.valid && svgExt.code === 'INVALID_FILE_EXTENSION', 'Rejects .svg extension');

  const gifFile = await validateProductImageFile(
    makeMockImageFile('anim.gif', 'image/gif', [0x47, 0x49, 0x46, 0x38])
  );
  assert(!gifFile.valid && gifFile.code === 'INVALID_FILE_EXTENSION', 'Rejects .gif extension');

  const emptyMime = await validateProductImageFile(
    makeMockImageFile('unknown.jpg', '', JPEG_HEADER)
  );
  assert(!emptyMime.valid && emptyMime.code === 'INVALID_FILE_MIME', 'Rejects missing/empty MIME type');

  const mimeExtMismatch = await validateProductImageFile(
    makeMockImageFile('fake.png', 'image/jpeg', JPEG_HEADER)
  );
  assert(!mimeExtMismatch.valid && mimeExtMismatch.code === 'MIME_EXTENSION_MISMATCH', 'Rejects extension/MIME mismatch');

  const spoofedMagic = await validateProductImageFile(
    makeMockImageFile('payload.jpg', 'image/jpeg', [0x3c, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74])
  );
  assert(!spoofedMagic.valid && spoofedMagic.code === 'INVALID_IMAGE_SIGNATURE', 'Rejects non-image payload disguised as .jpg');

  // 3. Direct upload flow, progress, failure, network interruption & cancellation
  console.log('\n3. Direct Upload Flow, Progress, Error & Network Interruption Handling');
  const progressEvents: number[] = [];
  const uploadedUrl = 'https://res.cloudinary.com/apaibay-media-demo/image/upload/v1733580000/products/sample_abc123.webp';
  const uploadResult = await uploadProductImageToCloudinary(
    makeMockImageFile('IMG_20261207_102233.jpg', 'image/jpeg', JPEG_HEADER, 240_000),
    {
      env: validEnv,
      onProgress: (pct) => progressEvents.push(pct),
      transport: async ({ endpoint, uploadPreset, onProgress }) => {
        assert(
          endpoint === 'https://api.cloudinary.com/v1_1/apaibay-media-demo/image/upload' &&
            uploadPreset === 'apaibay_unsigned_products',
          'Upload invokes Cloudinary v1_1 endpoint with unsigned preset only'
        );
        onProgress?.(40);
        onProgress?.(85);
        return {
          status: 200,
          body: {
            secure_url: uploadedUrl,
            bytes: 182_400,
            format: 'webp',
            width: 1200,
            height: 1200,
          },
        };
      },
    }
  );
  assert(
    uploadResult.secureUrl === uploadedUrl &&
      progressEvents.includes(5) &&
      progressEvents.includes(40) &&
      progressEvents.includes(85) &&
      progressEvents[progressEvents.length - 1] === 100,
    'Reports upload progress (5 -> 40 -> 85 -> 100%) and returns validated HTTPS URL'
  );

  // Cloudinary 400 preset error
  let cloudErrMsg = '';
  try {
    await uploadProductImageToCloudinary(
      makeMockImageFile('photo.png', 'image/png', PNG_HEADER),
      {
        env: validEnv,
        transport: async () => ({
          status: 400,
          body: { error: { message: 'Upload preset must be whitelisted for unsigned uploads' } },
        }),
      }
    );
  } catch (err: any) {
    cloudErrMsg = err?.message || '';
  }
  assert(
    cloudErrMsg.includes('Upload preset must be whitelisted'),
    'Surfaces Cloudinary error messages cleanly on HTTP failure'
  );

  // Network interruption
  let networkErrCode = '';
  try {
    await uploadProductImageToCloudinary(
      makeMockImageFile('photo.png', 'image/png', PNG_HEADER),
      {
        env: validEnv,
        transport: async () => {
          throw new Error('Failed to fetch / network offline');
        },
      }
    );
  } catch (err: any) {
    networkErrCode = err?.code || '';
  }
  assert(networkErrCode === 'NETWORK_ERROR', 'Handles network interruption cleanly with NETWORK_ERROR');

  // Abort / cancel
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  let abortCode = '';
  try {
    await uploadProductImageToCloudinary(
      makeMockImageFile('photo.webp', 'image/webp', WEBP_HEADER),
      {
        env: validEnv,
        signal: abortCtrl.signal,
        transport: async () => ({ status: 200, body: { secure_url: uploadedUrl } }),
      }
    );
  } catch (err: any) {
    abortCode = err?.code || '';
  }
  assert(abortCode === 'UPLOAD_CANCELLED', 'Respects AbortSignal cancellation cleanly');

  // Reject non-HTTPS returned URL
  let insecureUrlCode = '';
  try {
    await uploadProductImageToCloudinary(
      makeMockImageFile('photo.png', 'image/png', PNG_HEADER),
      {
        env: validEnv,
        transport: async () => ({
          status: 200,
          body: { secure_url: 'http://res.cloudinary.com/demo/image/upload/v1/test.png' },
        }),
      }
    );
  } catch (err: any) {
    insecureUrlCode = err?.code || '';
  }
  assert(insecureUrlCode === 'INVALID_RESPONSE_URL', 'Rejects non-HTTPS returned URLs');

  // 4. Mobile file selection & modal fallback checks
  console.log('\n4. Mobile Picker & SellerProductModal Graceful Fallback Verification');
  const modalSrc = fs.readFileSync(
    path.resolve('src/components/seller/SellerProductModal.tsx'),
    'utf8'
  );
  assert(
    PRODUCT_IMAGE_ACCEPT_ATTRIBUTE === 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp',
    'Accept attribute covers JPG, JPEG, PNG, and WebP for Android and desktop pickers'
  );
  assert(
    modalSrc.includes('accept={PRODUCT_IMAGE_ACCEPT_ATTRIBUTE}') &&
      !modalSrc.includes('capture='),
    'Modal file inputs support Android gallery & camera choice without forcing capture='
  );
  assert(
    modalSrc.includes('min-h-[44px]') && modalSrc.includes('multiple'),
    'Modal uses >=44px mobile touch targets and supports multi-photo gallery selection'
  );
  assert(
    modalSrc.includes('cloudinaryConfig.configured') &&
      modalSrc.includes('type="url"') &&
      modalSrc.includes('value={image}') &&
      modalSrc.includes('value={secondaryImage}') &&
      modalSrc.includes('value={galleryText}'),
    'Manual HTTPS URL inputs remain intact and active when Cloudinary upload is unconfigured'
  );

  // 5. End-to-end URL persistence through existing create/edit APIs
  console.log('\n5. Uploaded & Manual HTTPS URLs Through Existing Create/Edit Product APIs');
  const secondaryUploadedUrl = 'https://res.cloudinary.com/apaibay-media-demo/image/upload/v1733580001/products/hover_xyz.jpg';
  const manualHttpsUrl = 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?w=800';

  assert(
    validateProductFormInput({
      name: 'Kampot Silk Scarf',
      price: '29.00',
      originalPrice: '39.00',
      category: 'fashion',
      stock: '10',
      image: uploadedUrl,
      secondaryImage: secondaryUploadedUrl,
      galleryUrls: [uploadedUrl, manualHttpsUrl],
      status: 'active',
    }) === null,
    'Client form validation accepts Cloudinary uploaded HTTPS URLs alongside manual HTTPS URLs'
  );

  clearServerFirestoreTestStore();
  const app = express();
  app.use(express.json());
  app.use('/api/commerce', commerceRoutes);

  const server = await new Promise<any>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/api/commerce`;

  try {
    await setDoc(doc(db, 'sellers', 'seller_media_1'), {
      sellerId: 'seller_media_1',
      ownerUid: 'seller_media_1',
      storeName: 'Silk & Spice Cambodia',
      verificationStatus: 'verified',
      kycStatus: 'VERIFIED',
      rating: 5.0,
    });

    const sellerUser: AuthenticatedUser = {
      uid: 'seller_media_1',
      email: 'merchant@apaibay.com',
      emailVerified: true,
      role: 'seller',
      canonicalRole: 'SELLER',
      isAdmin: false,
      isSeller: true,
      isCustomer: false,
      sellerId: 'seller_media_1',
      accountStatus: 'active',
    };

    const createRes = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(sellerUser) },
      body: JSON.stringify({
        name: 'Kampot Silk Scarf',
        price: 29,
        originalPrice: 39,
        category: 'fashion',
        stock: 10,
        image: uploadedUrl,
        secondaryImage: secondaryUploadedUrl,
        gallery: [uploadedUrl, manualHttpsUrl],
        status: 'active',
      }),
    });
    const createJson = await createRes.json();
    assert(
      createRes.status === 201 &&
        createJson.product?.image === uploadedUrl &&
        createJson.product?.secondaryImage === secondaryUploadedUrl &&
        createJson.product?.gallery?.length === 2,
      'POST /api/commerce/products persists uploaded Cloudinary URLs + manual URLs cleanly'
    );

    const prodId = createJson.product.id;
    const newUploadedGalleryUrl = 'https://res.cloudinary.com/apaibay-media-demo/image/upload/v1733580005/products/detail_3.png';
    const patchRes = await fetch(`${baseUrl}/products/${prodId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(sellerUser) },
      body: JSON.stringify({
        image: manualHttpsUrl,
        gallery: [uploadedUrl, manualHttpsUrl, newUploadedGalleryUrl],
      }),
    });
    const patchJson = await patchRes.json();
    assert(
      patchRes.status === 200 &&
        patchJson.product?.image === manualHttpsUrl &&
        patchJson.product?.gallery?.length === 3 &&
        patchJson.product?.gallery?.[2] === newUploadedGalleryUrl,
      'PATCH /api/commerce/products/:id updates primary and gallery URLs cleanly in edit flow'
    );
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
