import { Product } from '../types';

export interface ResolvedProductMedia {
  productId: string;
  galleryImages: string[];
  mainImage: string;
  videoUrl: string | null;
}

export const MAX_PRODUCT_DETAIL_GALLERY_IMAGES = 10; // 1 primary + 1 secondary + up to 8 gallery

const VIDEO_EXT_REGEX = /\.(mp4|webm|mov|m4v)(?:$|[?#])/i;
const IMAGE_ONLY_EXT_REGEX = /\.(jpe?g|png|webp|gif|svg|avif|bmp|ico)(?:$|[?#])/i;

export function isSafeHttpMediaUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2000) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isVideoMediaUrl(raw: unknown): boolean {
  if (!isSafeHttpMediaUrl(raw)) return false;
  const trimmed = raw.trim();
  if (VIDEO_EXT_REGEX.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.hostname.toLowerCase().includes('cloudinary.com') &&
      /\/video\/upload(\/|$)/i.test(parsed.pathname)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function isProductImageCandidateUrl(
  raw: unknown,
  productVideoUrl?: string | null
): raw is string {
  if (!isSafeHttpMediaUrl(raw)) return false;
  const trimmed = raw.trim();
  if (productVideoUrl && trimmed === productVideoUrl.trim()) {
    return false;
  }
  if (isVideoMediaUrl(trimmed)) {
    return false;
  }
  return true;
}

export function isProductVideoCandidateUrl(raw: unknown): raw is string {
  if (!isSafeHttpMediaUrl(raw)) return false;
  const trimmed = raw.trim();
  if (IMAGE_ONLY_EXT_REGEX.test(trimmed) && !/\/video\/upload(\/|$)/i.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Resolves isolated media strictly from the selected product's own
 * `image`, `secondaryImage`, `gallery`, and `videoUrl` fields.
 * Never injects unrelated fallback thumbnails or preserves stale URLs from a previous product.
 */
export function resolveProductMedia(
  product: Product | null | undefined,
  options?: {
    expectedProductId?: string;
    activeImage?: string;
  }
): ResolvedProductMedia {
  if (!product || typeof product.id !== 'string' || !product.id.trim()) {
    return {
      productId: '',
      galleryImages: [],
      mainImage: '',
      videoUrl: null,
    };
  }

  const productId = product.id.trim();
  if (options?.expectedProductId && options.expectedProductId.trim() !== productId) {
    return {
      productId: '',
      galleryImages: [],
      mainImage: '',
      videoUrl: null,
    };
  }

  const videoUrl = isProductVideoCandidateUrl(product.videoUrl)
    ? product.videoUrl.trim()
    : null;

  const rawCandidates: unknown[] = [
    product.image,
    product.secondaryImage,
    ...(Array.isArray(product.gallery) ? product.gallery : []),
  ];

  const seen = new Set<string>();
  const galleryImages: string[] = [];

  for (const candidate of rawCandidates) {
    if (!isProductImageCandidateUrl(candidate, videoUrl)) {
      continue;
    }
    const cleanUrl = candidate.trim();
    if (seen.has(cleanUrl)) {
      continue;
    }
    seen.add(cleanUrl);
    galleryImages.push(cleanUrl);
    if (galleryImages.length >= MAX_PRODUCT_DETAIL_GALLERY_IMAGES) {
      break;
    }
  }

  const requestedActive = typeof options?.activeImage === 'string' ? options.activeImage.trim() : '';
  const mainImage =
    requestedActive && galleryImages.includes(requestedActive)
      ? requestedActive
      : galleryImages[0] || '';

  return {
    productId,
    galleryImages,
    mainImage,
    videoUrl,
  };
}
