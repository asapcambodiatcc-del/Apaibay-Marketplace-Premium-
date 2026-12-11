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
  buildUnsignedUploadFormData,
  MAX_PRODUCT_IMAGE_BYTES,
  MAX_PRODUCT_VIDEO_BYTES,
  PRODUCT_IMAGE_ACCEPT_ATTRIBUTE,
  PRODUCT_VIDEO_ACCEPT_ATTRIBUTE,
  ProductImageFileLike,
  resolveCloudinaryUploadConfig,
  resolveCloudinaryVideoUploadConfig,
  uploadProductImageToCloudinary,
  uploadProductVideoToCloudinary,
  validateProductImageFile,
  validateProductVideoFile,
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
const MP4_HEADER = [
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x6d, 0x70, 0x34, 0x32, // mp42
];
const WEBM_HEADER = [
  0x1a, 0x45, 0xdf, 0xa3, // EBML
  0x9f, 0x42, 0x86, 0x81,
];
const MOV_HEADER = [
  0x00, 0x00, 0x00, 0x14,
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x71, 0x74, 0x20, 0x20, // qt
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

  // Unsigned FormData check: only file + upload_preset, never api_key/api_secret/signature
  const unsignedFile =
    typeof File !== 'undefined'
      ? new File([new Uint8Array(JPEG_HEADER)], 'test.jpg', { type: 'image/jpeg' })
      : new Blob([new Uint8Array(JPEG_HEADER)], { type: 'image/jpeg' });
  const unsignedFd = buildUnsignedUploadFormData(
    unsignedFile as unknown as ProductImageFileLike,
    'apaibay_product_images'
  );
  const fdKeys = Array.from(unsignedFd.keys());
  assert(
    fdKeys.length === 2 &&
      fdKeys.includes('file') &&
      fdKeys.includes('upload_preset') &&
      !fdKeys.includes('api_key') &&
      !fdKeys.includes('api_secret') &&
      !fdKeys.includes('signature') &&
      unsignedFd.get('upload_preset') === 'apaibay_product_images',
    'Unsigned FormData includes only file and upload_preset (no api_key, api_secret, or signature)'
  );

  // Cloudinary 401 Unknown API key diagnostic (image)
  let image401Msg = '';
  try {
    await uploadProductImageToCloudinary(
      makeMockImageFile('photo.png', 'image/png', PNG_HEADER),
      {
        env: {
          VITE_CLOUDINARY_CLOUD_NAME: 'lm4tlscj',
          VITE_CLOUDINARY_UPLOAD_PRESET: 'apaibay_product_images',
        },
        transport: async () => ({
          status: 401,
          body: { error: { message: 'Unknown API key ' } },
        }),
      }
    );
  } catch (err: any) {
    image401Msg = err?.message || '';
  }
  assert(
    image401Msg.includes('lm4tlscj') &&
      image401Msg.includes('apaibay_product_images') &&
      image401Msg.includes('VITE_CLOUDINARY_CLOUD_NAME') &&
      image401Msg.includes('Unsigned uploads do not use a frontend API key'),
    'Translates Cloudinary 401 Unknown API key on image upload into actionable Cloud Name / preset message'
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

  // 4. Video upload configuration, validation, progress, errors & endpoint separation
  console.log('\n4. Video Upload Config, Validation, Progress, Errors & Endpoint Separation');
  const videoUnconfigured = resolveCloudinaryVideoUploadConfig({
    VITE_CLOUDINARY_CLOUD_NAME: 'lm4tlscj',
    VITE_CLOUDINARY_UPLOAD_PRESET: 'apaibay_product_images',
  });
  assert(
    !videoUnconfigured.configured && videoUnconfigured.uploadEndpoint === '',
    'Video upload stays disabled cleanly when VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET is missing'
  );

  const imageStillConfigured = resolveCloudinaryUploadConfig({
    VITE_CLOUDINARY_CLOUD_NAME: 'lm4tlscj',
    VITE_CLOUDINARY_UPLOAD_PRESET: 'apaibay_product_images',
  });
  assert(
    imageStillConfigured.configured &&
      imageStillConfigured.uploadEndpoint === 'https://api.cloudinary.com/v1_1/lm4tlscj/image/upload' &&
      imageStillConfigured.uploadPreset === 'apaibay_product_images',
    'Existing image upload configuration (lm4tlscj + apaibay_product_images) remains intact'
  );

  const validVideoEnv = {
    VITE_CLOUDINARY_CLOUD_NAME: 'lm4tlscj',
    VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET: 'apaibay_product_videos',
  };
  const videoCfg = resolveCloudinaryVideoUploadConfig(validVideoEnv);
  assert(
    videoCfg.configured &&
      videoCfg.uploadEndpoint === 'https://api.cloudinary.com/v1_1/lm4tlscj/video/upload' &&
      !videoCfg.uploadEndpoint.includes('/image/upload') &&
      videoCfg.uploadPreset === 'apaibay_product_videos',
    'Video upload uses existing Cloud Name and strictly targets /video/upload (never /image/upload)'
  );

  assert(
    (await validateProductVideoFile(makeMockImageFile('demo.mp4', 'video/mp4', MP4_HEADER, 1_500_000))).valid,
    'Accepts valid MP4 video file'
  );
  assert(
    (await validateProductVideoFile(makeMockImageFile('clip.webm', 'video/webm', WEBM_HEADER, 2_000_000))).valid,
    'Accepts valid WebM video file'
  );
  assert(
    (await validateProductVideoFile(makeMockImageFile('iphone.mov', 'video/quicktime', MOV_HEADER, 3_000_000))).valid,
    'Accepts valid MOV video file'
  );

  const oversizedVideo = await validateProductVideoFile(
    makeMockImageFile('huge.mp4', 'video/mp4', MP4_HEADER, MAX_PRODUCT_VIDEO_BYTES + 1)
  );
  assert(
    !oversizedVideo.valid && oversizedVideo.code === 'FILE_TOO_LARGE',
    'Rejects video exceeding 50 MB limit'
  );

  const wrongExtVideo = await validateProductVideoFile(
    makeMockImageFile('photo.jpg', 'image/jpeg', JPEG_HEADER)
  );
  assert(
    !wrongExtVideo.valid && wrongExtVideo.code === 'INVALID_FILE_EXTENSION',
    'Rejects image file passed to video validator'
  );

  const spoofedVideo = await validateProductVideoFile(
    makeMockImageFile('fake.mp4', 'video/mp4', [0x3c, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74, 0x3e])
  );
  assert(
    !spoofedVideo.valid && spoofedVideo.code === 'INVALID_VIDEO_SIGNATURE',
    'Rejects non-video payload disguised as .mp4'
  );

  const videoProgressEvents: number[] = [];
  const uploadedVideoUrl =
    'https://res.cloudinary.com/lm4tlscj/video/upload/v1733600000/products/demo_clip.mp4';
  const videoUploadRes = await uploadProductVideoToCloudinary(
    makeMockImageFile('product_demo.mp4', 'video/mp4', MP4_HEADER, 4_200_000),
    {
      env: validVideoEnv,
      onProgress: (pct) => videoProgressEvents.push(pct),
      transport: async ({ endpoint, uploadPreset, onProgress }) => {
        assert(
          endpoint === 'https://api.cloudinary.com/v1_1/lm4tlscj/video/upload' &&
            !endpoint.includes('/image/upload') &&
            uploadPreset === 'apaibay_product_videos',
          'Video upload invokes /video/upload endpoint with separate unsigned video preset'
        );
        onProgress?.(30);
        onProgress?.(75);
        return {
          status: 200,
          body: {
            secure_url: uploadedVideoUrl,
            bytes: 3_900_000,
            format: 'mp4',
            duration: 14.5,
          },
        };
      },
    }
  );
  assert(
    videoUploadRes.secureUrl === uploadedVideoUrl &&
      videoProgressEvents.includes(5) &&
      videoProgressEvents.includes(30) &&
      videoProgressEvents.includes(75) &&
      videoProgressEvents[videoProgressEvents.length - 1] === 100,
    'Video upload tracks progress (5 -> 30 -> 75 -> 100%) and returns validated HTTPS URL'
  );

  let videoCloudErr = '';
  try {
    await uploadProductVideoToCloudinary(
      makeMockImageFile('clip.mp4', 'video/mp4', MP4_HEADER),
      {
        env: validVideoEnv,
        transport: async () => ({
          status: 400,
          body: { error: { message: 'Unsupported video preset configuration' } },
        }),
      }
    );
  } catch (err: any) {
    videoCloudErr = err?.message || '';
  }
  assert(
    videoCloudErr.includes('Unsupported video preset configuration'),
    'Surfaces Cloudinary video upload error messages cleanly'
  );

  let video401Err = '';
  try {
    await uploadProductVideoToCloudinary(
      makeMockImageFile('clip.mp4', 'video/mp4', MP4_HEADER),
      {
        env: validVideoEnv,
        transport: async () => ({
          status: 401,
          body: { error: { message: 'Unknown API key ' } },
        }),
      }
    );
  } catch (err: any) {
    video401Err = err?.message || '';
  }
  assert(
    video401Err.includes('lm4tlscj') &&
      video401Err.includes('apaibay_product_videos') &&
      video401Err.includes('VITE_CLOUDINARY_CLOUD_NAME') &&
      video401Err.includes('Unsigned uploads do not use a frontend API key'),
    'Translates Cloudinary 401 Unknown API key on video upload into actionable Cloud Name / preset message'
  );

  const emptyVideo = await validateProductVideoFile(
    makeMockImageFile('empty.mp4', 'video/mp4', MP4_HEADER, 0)
  );
  assert(!emptyVideo.valid && emptyVideo.code === 'INVALID_FILE_SIZE', 'Rejects 0-byte empty video');

  const videoMimeMismatch = await validateProductVideoFile(
    makeMockImageFile('clip.webm', 'video/mp4', MP4_HEADER)
  );
  assert(
    !videoMimeMismatch.valid && videoMimeMismatch.code === 'MIME_EXTENSION_MISMATCH',
    'Rejects video extension/MIME mismatch'
  );

  let videoUnconfiguredCode = '';
  let videoTransportCalled = false;
  try {
    await uploadProductVideoToCloudinary(
      makeMockImageFile('demo.mp4', 'video/mp4', MP4_HEADER),
      {
        env: { VITE_CLOUDINARY_CLOUD_NAME: 'lm4tlscj' },
        transport: async () => {
          videoTransportCalled = true;
          return { status: 200, body: {} };
        },
      }
    );
  } catch (err: any) {
    videoUnconfiguredCode = err?.code || '';
  }
  assert(
    !videoTransportCalled && videoUnconfiguredCode === 'CLOUDINARY_VIDEO_NOT_CONFIGURED',
    'Blocked video upload when VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET is missing without network calls'
  );

  let videoNetCode = '';
  try {
    await uploadProductVideoToCloudinary(
      makeMockImageFile('demo.mp4', 'video/mp4', MP4_HEADER),
      {
        env: validVideoEnv,
        transport: async () => {
          throw new Error('Network offline');
        },
      }
    );
  } catch (err: any) {
    videoNetCode = err?.code || '';
  }
  assert(videoNetCode === 'NETWORK_ERROR', 'Handles video upload network interruption with NETWORK_ERROR');

  const videoAbortCtrl = new AbortController();
  videoAbortCtrl.abort();
  let videoAbortCode = '';
  try {
    await uploadProductVideoToCloudinary(
      makeMockImageFile('demo.mp4', 'video/mp4', MP4_HEADER),
      {
        env: validVideoEnv,
        signal: videoAbortCtrl.signal,
        transport: async () => ({ status: 200, body: { secure_url: uploadedVideoUrl } }),
      }
    );
  } catch (err: any) {
    videoAbortCode = err?.code || '';
  }
  assert(videoAbortCode === 'UPLOAD_CANCELLED', 'Respects AbortSignal cancellation for video uploads');

  let videoInsecureUrlCode = '';
  try {
    await uploadProductVideoToCloudinary(
      makeMockImageFile('demo.mp4', 'video/mp4', MP4_HEADER),
      {
        env: validVideoEnv,
        transport: async () => ({
          status: 200,
          body: { secure_url: 'http://res.cloudinary.com/lm4tlscj/video/upload/v1/demo.mp4' },
        }),
      }
    );
  } catch (err: any) {
    videoInsecureUrlCode = err?.code || '';
  }
  assert(videoInsecureUrlCode === 'INVALID_RESPONSE_URL', 'Rejects non-HTTPS video URLs from Cloudinary');

  // 5. SellerProductModal URL input removal & mobile Upload Photos + Upload Video UI checks
  console.log('\n5. SellerProductModal URL Input Removal & Photo/Video Picker Verification');
  const modalSrc = fs.readFileSync(
    path.resolve('src/components/seller/SellerProductModal.tsx'),
    'utf8'
  );
  assert(
    !modalSrc.includes('type="url"') &&
      !modalSrc.includes('galleryText') &&
      !modalSrc.includes('Primary Image URL') &&
      !modalSrc.includes('Secondary / Hover Image URL') &&
      !modalSrc.includes('Additional Gallery Image URLs'),
    'SellerProductModal exposes zero visible URL input fields'
  );
  assert(
    PRODUCT_IMAGE_ACCEPT_ATTRIBUTE === 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp' &&
      PRODUCT_VIDEO_ACCEPT_ATTRIBUTE.includes('video/mp4') &&
      PRODUCT_VIDEO_ACCEPT_ATTRIBUTE.includes('video/webm') &&
      PRODUCT_VIDEO_ACCEPT_ATTRIBUTE.includes('video/quicktime'),
    'Accept attributes cover supported images and videos for Android and desktop pickers'
  );
  assert(
    modalSrc.includes('accept={PRODUCT_IMAGE_ACCEPT_ATTRIBUTE}') &&
      modalSrc.includes('accept={PRODUCT_VIDEO_ACCEPT_ATTRIBUTE}') &&
      !modalSrc.includes('capture='),
    'Modal photo and video pickers support Android gallery & camera choice without forcing capture='
  );
  assert(
    modalSrc.includes('Upload Photos') &&
      modalSrc.includes('Upload Video') &&
      modalSrc.includes('min-h-[44px]') &&
      modalSrc.includes('multiple') &&
      modalSrc.includes('<video'),
    'Modal provides Upload Photos & Upload Video buttons, >=44px mobile targets, multi-select, and video preview'
  );
  assert(
    modalSrc.includes('handleRemovePrimaryPhoto') &&
      modalSrc.includes('handleRemoveSecondaryPhoto') &&
      modalSrc.includes('handleRemoveGalleryPhoto') &&
      modalSrc.includes('handleReplaceGalleryPhoto') &&
      modalSrc.includes('handleRemoveVideo'),
    'Modal supports removing and replacing primary, secondary, gallery photos, and video'
  );

  // 6. End-to-end internal Cloudinary image + video URL persistence through product APIs
  console.log('\n6. Internal Cloudinary Image & Video URL Persistence Through Create/Edit APIs');
  const secondaryUploadedUrl =
    'https://res.cloudinary.com/lm4tlscj/image/upload/v1733580001/products/hover_xyz.jpg';
  const galleryUploadedUrl =
    'https://res.cloudinary.com/lm4tlscj/image/upload/v1733580002/products/angle_1.webp';

  assert(
    validateProductFormInput({
      name: 'Kampot Silk Scarf',
      price: '29.00',
      originalPrice: '39.00',
      category: 'fashion',
      stock: '10',
      image: uploadedUrl,
      secondaryImage: secondaryUploadedUrl,
      galleryUrls: [uploadedUrl, galleryUploadedUrl],
      videoUrl: uploadedVideoUrl,
      status: 'active',
    }) === null,
    'Client form validation accepts Cloudinary uploaded image URLs and videoUrl'
  );

  assert(
    validateProductFormInput({
      name: 'Kampot Silk Scarf',
      price: '29.00',
      category: 'fashion',
      stock: '10',
      image: uploadedUrl,
      videoUrl: 'javascript:alert(1)',
      status: 'active',
    }) !== null,
    'Client form validation rejects unsafe non-http(s) videoUrl'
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
        gallery: [uploadedUrl, galleryUploadedUrl],
        videoUrl: uploadedVideoUrl,
        status: 'active',
      }),
    });
    const createJson = await createRes.json();
    assert(
      createRes.status === 201 &&
        createJson.product?.image === uploadedUrl &&
        createJson.product?.secondaryImage === secondaryUploadedUrl &&
        createJson.product?.gallery?.length === 2 &&
        createJson.product?.videoUrl === uploadedVideoUrl,
      'POST /api/commerce/products persists Cloudinary image URLs and videoUrl internally'
    );

    const badVideoCreateRes = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(sellerUser) },
      body: JSON.stringify({
        name: 'Bad Video Product',
        price: 15,
        category: 'fashion',
        stock: 5,
        image: uploadedUrl,
        videoUrl: 'javascript:alert(1)',
        status: 'draft',
      }),
    });
    assert(
      badVideoCreateRes.status === 400,
      'POST /api/commerce/products rejects invalid non-http(s) videoUrl'
    );

    const prodId = createJson.product.id;
    const newUploadedGalleryUrl =
      'https://res.cloudinary.com/lm4tlscj/image/upload/v1733580005/products/detail_3.png';
    const replacedVideoUrl =
      'https://res.cloudinary.com/lm4tlscj/video/upload/v1733600009/products/demo_v2.webm';
    const patchRes = await fetch(`${baseUrl}/products/${prodId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(sellerUser) },
      body: JSON.stringify({
        image: galleryUploadedUrl,
        gallery: [uploadedUrl, galleryUploadedUrl, newUploadedGalleryUrl],
        videoUrl: replacedVideoUrl,
      }),
    });
    const patchJson = await patchRes.json();
    assert(
      patchRes.status === 200 &&
        patchJson.product?.image === galleryUploadedUrl &&
        patchJson.product?.gallery?.length === 3 &&
        patchJson.product?.gallery?.[2] === newUploadedGalleryUrl &&
        patchJson.product?.videoUrl === replacedVideoUrl,
      'PATCH /api/commerce/products/:id updates images and replaces videoUrl cleanly'
    );

    const removeMediaRes = await fetch(`${baseUrl}/products/${prodId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': JSON.stringify(sellerUser) },
      body: JSON.stringify({
        secondaryImage: null,
        videoUrl: null,
      }),
    });
    const removeMediaJson = await removeMediaRes.json();
    assert(
      removeMediaRes.status === 200 &&
        removeMediaJson.product?.secondaryImage === null &&
        removeMediaJson.product?.videoUrl === null,
      'PATCH /api/commerce/products/:id clears removed secondaryImage and videoUrl cleanly'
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
