import fs from 'fs';
import path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Product } from '../src/types';
import { LanguageProvider } from '../src/i18n/LanguageContext';
import { ProductDetailModal } from '../src/components/ProductDetailModal';
import {
  resolveProductMedia,
  MAX_PRODUCT_DETAIL_GALLERY_IMAGES,
} from '../src/utils/productMedia';

let passed = 0;
let failed = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  if (condition) {
    passed++;
    console.log(`  [PASS] ${testName}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${testName}${detail ? ` (${detail})` : ''}`);
  }
}

const SMART_WATCH_IMAGE: string =
  'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=800&q=80';
const SMART_WATCH_ALT: string =
  'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=1000&q=85';
const HEADPHONE_IMAGE: string =
  'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&w=800&q=80';
const HEADPHONE_ALT: string =
  'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&w=1000&q=85';

const FERRARI_IMAGES: string[] = [
  'https://res.cloudinary.com/lm4tlscj/image/upload/v1734000001/ferrari-1.jpg',
  'https://res.cloudinary.com/lm4tlscj/image/upload/v1734000002/ferrari-2.jpg',
  'https://res.cloudinary.com/lm4tlscj/image/upload/v1734000003/ferrari-3.jpg',
  'https://res.cloudinary.com/lm4tlscj/image/upload/v1734000004/ferrari-4.jpg',
  'https://res.cloudinary.com/lm4tlscj/image/upload/v1734000005/ferrari-5.jpg',
  'https://res.cloudinary.com/lm4tlscj/image/upload/v1734000006/ferrari-6.jpg',
];

const FERRARI_VIDEO: string =
  'https://res.cloudinary.com/lm4tlscj/video/upload/v1734000007/ferrari-showcase.mp4';

const SMART_WATCH_VIDEO: string =
  'https://res.cloudinary.com/lm4tlscj/video/upload/v1734000099/smartwatch-clip.mp4';

function makeProduct(overrides: Partial<Product> & { id: string; name: string }): Product {
  return {
    slug: overrides.slug || overrides.id,
    category: overrides.category || 'electronics',
    brand: overrides.brand || 'Apaibay Merchant',
    image: overrides.image ?? '',
    price: overrides.price ?? 99.99,
    originalPrice: overrides.originalPrice ?? 129.99,
    discountPercentage: overrides.discountPercentage ?? 23,
    rating: overrides.rating ?? 4.9,
    reviewCount: overrides.reviewCount ?? 42,
    seller: overrides.seller || {
      id: 'seller-1',
      name: 'Verified Store',
      verified: true,
      rating: 4.9,
    },
    inStock: overrides.inStock ?? true,
    stock: overrides.stock ?? 10,
    stockCount: overrides.stockCount ?? 10,
    description: overrides.description || `${overrides.name} authentic listing`,
    features: overrides.features || ['Verified quality'],
    tags: overrides.tags || ['featured'],
    ...overrides,
  };
}

function renderModalHtml(product: Product): string {
  return renderToStaticMarkup(
    React.createElement(
      LanguageProvider,
      null,
      React.createElement(ProductDetailModal, {
        product,
        onClose: () => {},
        onAddToCart: () => {},
        onBuyNow: () => {},
        isWishlisted: false,
        onToggleWishlist: () => {},
      })
    )
  );
}

console.log('====================================================');
console.log('APAIBAY PRODUCT DETAIL MEDIA ISOLATION TEST SUITE');
console.log('====================================================\n');

const ferrariWithSixImagesAndVideo = makeProduct({
  id: 'prod-ferrari-sf90',
  name: 'Ferrari SF90 Stradale Diecast Collector Edition',
  slug: 'ferrari-sf90-stradale',
  category: 'automotive',
  brand: 'Ferrari',
  image: FERRARI_IMAGES[0],
  secondaryImage: FERRARI_IMAGES[1],
  gallery: FERRARI_IMAGES.slice(2), // 4 more = 6 total
  videoUrl: FERRARI_VIDEO,
});

const ferrariPrimaryPlusFiveGallery = makeProduct({
  id: 'prod-ferrari-f40',
  name: 'Ferrari F40 Competizione',
  slug: 'ferrari-f40',
  category: 'automotive',
  brand: 'Ferrari',
  image: FERRARI_IMAGES[0],
  gallery: FERRARI_IMAGES.slice(1), // 5 gallery images + 1 primary = 6 total
});

const ferrariMinimalNoVideo = makeProduct({
  id: 'prod-ferrari-roma',
  name: 'Ferrari Roma Keychain',
  slug: 'ferrari-roma-keychain',
  category: 'automotive',
  brand: 'Ferrari',
  image: FERRARI_IMAGES[0],
  // No secondaryImage, no gallery, no videoUrl
});

const smartWatchProduct = makeProduct({
  id: 'prod-smartwatch-1',
  name: 'ChronoFit Smart Watch Ultra',
  slug: 'chronofit-smart-watch',
  category: 'electronics',
  brand: 'ChronoFit',
  image: SMART_WATCH_IMAGE,
  secondaryImage: SMART_WATCH_ALT,
  gallery: [SMART_WATCH_IMAGE],
  videoUrl: SMART_WATCH_VIDEO,
});

const headphoneProduct = makeProduct({
  id: 'prod-headphones-1',
  name: 'StudioPro ANC Headphones',
  slug: 'studiopro-anc-headphones',
  category: 'audio-accessories',
  brand: 'StudioPro',
  image: HEADPHONE_IMAGE,
  secondaryImage: HEADPHONE_ALT,
});

// 1. Ferrari displays only Ferrari images
console.log('1. Ferrari Product Displays Only Ferrari Images');
const ferrariMedia = resolveProductMedia(ferrariWithSixImagesAndVideo, {
  expectedProductId: ferrariWithSixImagesAndVideo.id,
});
assert(
  ferrariMedia.galleryImages.length === 6,
  'Ferrari with 6 uploaded images resolves all 6 gallery images'
);
assert(
  ferrariMedia.galleryImages.every((url, i) => url === FERRARI_IMAGES[i]),
  'All resolved Ferrari gallery images match ONLY Ferrari URLs in order'
);
assert(
  ferrariMedia.mainImage === FERRARI_IMAGES[0],
  'Ferrari initial mainImage is Ferrari primary image'
);

const ferrariMinimalMedia = resolveProductMedia(ferrariMinimalNoVideo, {
  expectedProductId: ferrariMinimalNoVideo.id,
});
assert(
  ferrariMinimalMedia.galleryImages.length === 1 &&
    ferrariMinimalMedia.galleryImages[0] === FERRARI_IMAGES[0],
  'Single-image Ferrari product shows only its 1 Ferrari image (no fallback Watch/Headphone thumbnails injected)'
);

const ferrariModalHtml = renderModalHtml(ferrariWithSixImagesAndVideo);
assert(
  FERRARI_IMAGES.every((url) => ferrariModalHtml.includes(url)),
  'Rendered Ferrari modal HTML contains all 6 Ferrari image URLs'
);

// 2. Smart Watch images never appear in Ferrari gallery
console.log('\n2. Smart Watch Images Never Appear in Ferrari Gallery');
const ferrariMinimalHtml = renderModalHtml(ferrariMinimalNoVideo);
assert(
  !ferrariMedia.galleryImages.some((u) => u.includes('photo-1523275335684')) &&
    !ferrariMinimalMedia.galleryImages.some((u) => u.includes('photo-1523275335684')),
  'Smart Watch URL (photo-1523275335684) never appears in Ferrari resolved gallery'
);
assert(
  !ferrariModalHtml.includes('photo-1523275335684') &&
    !ferrariMinimalHtml.includes('photo-1523275335684'),
  'Smart Watch URL (photo-1523275335684) never appears in rendered Ferrari modal HTML'
);

// 3. Headphone images never appear in Ferrari gallery
console.log('\n3. Headphone Images Never Appear in Ferrari Gallery');
assert(
  !ferrariMedia.galleryImages.some((u) => u.includes('photo-1505740420928')) &&
    !ferrariMinimalMedia.galleryImages.some((u) => u.includes('photo-1505740420928')),
  'Headphone URL (photo-1505740420928) never appears in Ferrari resolved gallery'
);
assert(
  !ferrariModalHtml.includes('photo-1505740420928') &&
    !ferrariMinimalHtml.includes('photo-1505740420928'),
  'Headphone URL (photo-1505740420928) never appears in rendered Ferrari modal HTML'
);

// 4. Six uploaded images & thumbnail switching + up to max limit
console.log('\n4. Six Uploaded Images & Thumbnail Selection');
const sixViaGalleryOnly = resolveProductMedia(ferrariPrimaryPlusFiveGallery, {
  expectedProductId: ferrariPrimaryPlusFiveGallery.id,
});
assert(
  sixViaGalleryOnly.galleryImages.length === 6 &&
    sixViaGalleryOnly.galleryImages.every((url, i) => url === FERRARI_IMAGES[i]),
  '1 primary + 5 gallery images (6 total) display correctly without truncation or duplicates'
);

let allThumbsSwitchMain = true;
for (const thumbUrl of FERRARI_IMAGES) {
  const switched = resolveProductMedia(ferrariWithSixImagesAndVideo, {
    expectedProductId: ferrariWithSixImagesAndVideo.id,
    activeImage: thumbUrl,
  });
  if (switched.mainImage !== thumbUrl) {
    allThumbsSwitchMain = false;
  }
}
assert(
  allThumbsSwitchMain,
  'Clicking any of the 6 Ferrari thumbnails updates mainImage to that exact thumbnail URL'
);

const twelveImagesProduct = makeProduct({
  id: 'prod-many-images',
  name: 'Ferrari Collection Box',
  image: FERRARI_IMAGES[0],
  secondaryImage: FERRARI_IMAGES[1],
  gallery: Array.from({ length: 10 }, (_, i) => `https://res.cloudinary.com/lm4tlscj/image/upload/v173400001${i}/extra-${i}.jpg`),
});
const maxLimitMedia = resolveProductMedia(twelveImagesProduct, {
  expectedProductId: twelveImagesProduct.id,
});
assert(
  maxLimitMedia.galleryImages.length === MAX_PRODUCT_DETAIL_GALLERY_IMAGES &&
    MAX_PRODUCT_DETAIL_GALLERY_IMAGES === 10,
  'Gallery respects supported limit up to 10 unique images (1 primary + 1 secondary + 8 gallery)'
);

const dupProduct = makeProduct({
  id: 'prod-dups',
  name: 'Ferrari Duplicate Check',
  image: FERRARI_IMAGES[0],
  secondaryImage: FERRARI_IMAGES[0],
  gallery: [FERRARI_IMAGES[0], FERRARI_IMAGES[1], FERRARI_IMAGES[1]],
});
assert(
  resolveProductMedia(dupProduct).galleryImages.length === 2,
  'Duplicate URLs across image, secondaryImage, and gallery are deduplicated cleanly'
);

// 5. One uploaded video appears only in separate video player (never in image thumbnails)
console.log('\n5. Separate Video Player & Gallery Video Exclusion');
assert(
  ferrariMedia.videoUrl === FERRARI_VIDEO &&
    !ferrariMedia.galleryImages.includes(FERRARI_VIDEO),
  'Ferrari videoUrl resolves to separate video player and never enters galleryImages'
);
assert(
  ferrariModalHtml.includes('aria-label="Product Video"') &&
    ferrariModalHtml.includes(`<video`) &&
    ferrariModalHtml.includes(`src="${FERRARI_VIDEO}"`) &&
    ferrariModalHtml.includes('controls'),
  'Rendered Ferrari modal displays videoUrl inside a dedicated <video controls> section'
);

const pollutedGalleryProduct = makeProduct({
  id: 'prod-video-in-gallery',
  name: 'Ferrari 296 GTB',
  image: FERRARI_IMAGES[0],
  secondaryImage: 'https://res.cloudinary.com/lm4tlscj/video/upload/v1734000020/clip-alt.webm',
  gallery: [FERRARI_IMAGES[1], FERRARI_VIDEO, 'https://example.com/demo.mp4'],
  videoUrl: FERRARI_VIDEO,
});
const pollutedResolved = resolveProductMedia(pollutedGalleryProduct);
assert(
  pollutedResolved.galleryImages.length === 2 &&
    pollutedResolved.galleryImages[0] === FERRARI_IMAGES[0] &&
    pollutedResolved.galleryImages[1] === FERRARI_IMAGES[1] &&
    pollutedResolved.videoUrl === FERRARI_VIDEO,
  'Video URLs (.mp4, .webm, Cloudinary /video/upload/) are excluded from image thumbnails'
);

// Ensure img tags never receive videoUrl in rendered HTML
const imgTagSrcs = Array.from(ferrariModalHtml.matchAll(/<img[^>]+src="([^"]+)"/g)).map((m) => m[1]);
assert(
  imgTagSrcs.length > 0 && !imgTagSrcs.some((src) => src === FERRARI_VIDEO || src.includes('/video/upload/')),
  'No <img> thumbnail or main image uses a video URL'
);

// 6. Products without videos do not show an empty video section
console.log('\n6. Products Without Video Hide Video Section');
assert(
  ferrariMinimalMedia.videoUrl === null,
  'Product without videoUrl resolves videoUrl as null'
);
assert(
  !ferrariMinimalHtml.includes('<video') && !ferrariMinimalHtml.includes('aria-label="Product Video"'),
  'Product without videoUrl does NOT render a <video> player or empty Product Video section'
);

// 7. Switching between products does not mix images or videos (data isolation)
console.log('\n7. Cross-Product Navigation & State Isolation');
const switchedFromWatchToFerrari = resolveProductMedia(ferrariWithSixImagesAndVideo, {
  expectedProductId: ferrariWithSixImagesAndVideo.id,
  activeImage: SMART_WATCH_IMAGE, // simulated stale activeImage from previously viewed Smart Watch
});
assert(
  switchedFromWatchToFerrari.mainImage === FERRARI_IMAGES[0] &&
    switchedFromWatchToFerrari.mainImage !== SMART_WATCH_IMAGE &&
    switchedFromWatchToFerrari.videoUrl === FERRARI_VIDEO &&
    switchedFromWatchToFerrari.videoUrl !== SMART_WATCH_VIDEO,
  'Stale Smart Watch activeImage is rejected when viewing Ferrari; Ferrari falls back to Ferrari main image & video'
);

const switchedFromHeadphonesToMinimalFerrari = resolveProductMedia(ferrariMinimalNoVideo, {
  expectedProductId: ferrariMinimalNoVideo.id,
  activeImage: HEADPHONE_IMAGE, // simulated stale activeImage from Headphones
});
assert(
  switchedFromHeadphonesToMinimalFerrari.mainImage === FERRARI_IMAGES[0] &&
    switchedFromHeadphonesToMinimalFerrari.videoUrl === null &&
    switchedFromHeadphonesToMinimalFerrari.galleryImages.length === 1,
  'Stale Headphone activeImage is rejected when switching to no-video Ferrari'
);

const mismatchedProductCheck = resolveProductMedia(smartWatchProduct, {
  expectedProductId: ferrariWithSixImagesAndVideo.id,
});
assert(
  mismatchedProductCheck.galleryImages.length === 0 &&
    mismatchedProductCheck.mainImage === '' &&
    mismatchedProductCheck.videoUrl === null,
  'Mismatched product record ID returns empty isolated media instead of leaking another product'
);

const decodeHtmlSrc = (html: string) => html.replace(/&amp;/g, '&');
const watchHtml = decodeHtmlSrc(renderModalHtml(smartWatchProduct));
const headphoneHtml = decodeHtmlSrc(renderModalHtml(headphoneProduct));
const backToFerrariHtml = decodeHtmlSrc(renderModalHtml(ferrariMinimalNoVideo));
assert(
  watchHtml.includes(SMART_WATCH_IMAGE) &&
    watchHtml.includes(SMART_WATCH_VIDEO) &&
    !watchHtml.includes(FERRARI_IMAGES[0]) &&
    headphoneHtml.includes(HEADPHONE_IMAGE) &&
    !headphoneHtml.includes(SMART_WATCH_IMAGE) &&
    !headphoneHtml.includes('<video') &&
    backToFerrariHtml.includes(FERRARI_IMAGES[0]) &&
    !backToFerrariHtml.includes(SMART_WATCH_IMAGE) &&
    !backToFerrariHtml.includes(HEADPHONE_IMAGE) &&
    !backToFerrariHtml.includes('<video'),
  'Sequential modal renders across Watch -> Headphones -> Ferrari never mix images or videos'
);

// 8. Source & Architecture Regression Checks (ProductDetailPage, ProductDetailModal, FirebaseProductRepository)
console.log('\n8. Source & State Synchronization Audit');
const detailPageSrc = fs.readFileSync(path.resolve('src/pages/ProductDetailPage.tsx'), 'utf8');
const detailModalSrc = fs.readFileSync(path.resolve('src/components/ProductDetailModal.tsx'), 'utf8');
const firebaseRepoSrc = fs.readFileSync(
  path.resolve('src/repositories/firebase/FirebaseProductRepository.ts'),
  'utf8'
);

assert(
  !detailPageSrc.includes('photo-1523275335684') &&
    !detailPageSrc.includes('photo-1505740420928') &&
    !detailModalSrc.includes('photo-1523275335684') &&
    !detailModalSrc.includes('photo-1505740420928'),
  'ProductDetailPage.tsx and ProductDetailModal.tsx contain zero hardcoded Watch or Headphone fallback URLs'
);
assert(
  detailPageSrc.includes('resolveProductMedia') &&
    detailModalSrc.includes('resolveProductMedia'),
  'Both ProductDetailPage.tsx and ProductDetailModal.tsx resolve media via isolated resolveProductMedia helper'
);
assert(
  detailPageSrc.includes('useMemo<Product | null>') &&
    detailPageSrc.includes('key={`media-col-${product.id}`}') &&
    detailPageSrc.includes('key={`${product.id}-${displayImage}`}') &&
    detailPageSrc.includes('[product?.id]'),
  'ProductDetailPage resolves product synchronously by slug and keys media elements by product.id to prevent stale cross-navigation media'
);
assert(
  detailPageSrc.includes('aria-label="Product Video"') &&
    detailPageSrc.includes('{productVideoUrl && (') &&
    detailModalSrc.includes('aria-label="Product Video"') &&
    detailModalSrc.includes('{productVideoUrl && ('),
  'Both detail views conditionally render the separate Product Video section only when productVideoUrl is present'
);
assert(
  firebaseRepoSrc.indexOf('...(d.data() as Omit<Product') <
    firebaseRepoSrc.indexOf('id: d.id') &&
    firebaseRepoSrc.indexOf('...(docSnap.data() as Omit<Product') <
      firebaseRepoSrc.indexOf('id: docSnap.id'),
  'FirebaseProductRepository ensures Firestore document ID overrides any stale embedded id field'
);

console.log('\n====================================================');
console.log(`PRODUCT DETAIL MEDIA RESULTS: ${passed} passed, ${failed} failed`);
console.log('====================================================');

if (failed > 0) {
  process.exit(1);
}
