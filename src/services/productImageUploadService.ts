import { isValidHttpImageUrl } from '../components/seller/sellerUtils';

export const MAX_PRODUCT_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per image
export const MAX_PRODUCT_IMAGE_MB = 10;

export const ALLOWED_PRODUCT_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

export const ALLOWED_PRODUCT_IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
]);

export const PRODUCT_IMAGE_ACCEPT_ATTRIBUTE =
  'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp';

export const MAX_PRODUCT_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB per video
export const MAX_PRODUCT_VIDEO_MB = 50;

export const ALLOWED_PRODUCT_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v',
]);

export const ALLOWED_PRODUCT_VIDEO_EXTENSIONS = new Set([
  'mp4',
  'webm',
  'mov',
  'm4v',
]);

export const PRODUCT_VIDEO_ACCEPT_ATTRIBUTE =
  'video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.m4v';

export interface CloudinaryUploadConfig {
  configured: boolean;
  cloudName: string;
  uploadPreset: string;
  uploadEndpoint: string;
}

export interface ProductImageFileLike {
  name: string;
  type: string;
  size: number;
  slice?: (start?: number, end?: number) => Blob;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

export interface CloudinaryUploadResponse {
  secureUrl: string;
  bytes?: number;
  format?: string;
  width?: number;
  height?: number;
  duration?: number;
}

export interface CloudinaryTransportParams {
  endpoint: string;
  cloudName: string;
  uploadPreset: string;
  file: ProductImageFileLike;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
  timeoutMs: number;
}

export type CloudinaryUploadTransport = (
  params: CloudinaryTransportParams
) => Promise<{ status: number; body: any }>;

export class ProductImageUploadError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProductImageUploadError';
    this.code = code;
  }
}

export const RUNTIME_CONFIG_SCRIPT_ID = 'apaibay-runtime-config';

const SAFE_CLOUD_NAME_REGEX = /^[a-z0-9_-]{2,80}$/i;
const SAFE_PRESET_NAME_REGEX = /^[a-z0-9._-]{1,120}$/i;

declare global {
  interface ImportMetaEnv {
    readonly VITE_CLOUDINARY_CLOUD_NAME?: string;
    readonly VITE_CLOUDINARY_UPLOAD_PRESET?: string;
    readonly VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET?: string;
  }
  interface ImportMeta {
    readonly env?: ImportMetaEnv;
  }
}

export interface RuntimeCloudinaryEnvValues {
  VITE_CLOUDINARY_CLOUD_NAME?: string;
  VITE_CLOUDINARY_UPLOAD_PRESET?: string;
  VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET?: string;
}

const RUNTIME_GLOBAL_KEY = '__APAIBAY_RUNTIME_CONFIG__';
let pendingRuntimeConfigPromise: Promise<boolean> | null = null;

function sanitizeRuntimeEnvObject(raw: unknown): RuntimeCloudinaryEnvValues {
  if (!raw || typeof raw !== 'object') {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const out: RuntimeCloudinaryEnvValues = {};

  if (typeof obj.VITE_CLOUDINARY_CLOUD_NAME === 'string' && obj.VITE_CLOUDINARY_CLOUD_NAME.trim()) {
    out.VITE_CLOUDINARY_CLOUD_NAME = obj.VITE_CLOUDINARY_CLOUD_NAME.trim();
  }
  if (typeof obj.VITE_CLOUDINARY_UPLOAD_PRESET === 'string' && obj.VITE_CLOUDINARY_UPLOAD_PRESET.trim()) {
    out.VITE_CLOUDINARY_UPLOAD_PRESET = obj.VITE_CLOUDINARY_UPLOAD_PRESET.trim();
  }
  if (
    typeof obj.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET === 'string' &&
    obj.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET.trim()
  ) {
    out.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET = obj.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET.trim();
  }
  return out;
}

export function readInjectedRuntimeClientEnv(): RuntimeCloudinaryEnvValues {
  let fromDom: RuntimeCloudinaryEnvValues = {};
  try {
    if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      const el = document.getElementById(RUNTIME_CONFIG_SCRIPT_ID);
      const rawJson = el?.textContent?.trim();
      if (rawJson) {
        fromDom = sanitizeRuntimeEnvObject(JSON.parse(rawJson));
      }
    }
  } catch {
    fromDom = {};
  }

  let fromGlobal: RuntimeCloudinaryEnvValues = {};
  try {
    fromGlobal = sanitizeRuntimeEnvObject((globalThis as Record<string, unknown>)[RUNTIME_GLOBAL_KEY]);
  } catch {
    fromGlobal = {};
  }

  return {
    VITE_CLOUDINARY_CLOUD_NAME:
      fromGlobal.VITE_CLOUDINARY_CLOUD_NAME || fromDom.VITE_CLOUDINARY_CLOUD_NAME,
    VITE_CLOUDINARY_UPLOAD_PRESET:
      fromGlobal.VITE_CLOUDINARY_UPLOAD_PRESET || fromDom.VITE_CLOUDINARY_UPLOAD_PRESET,
    VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET:
      fromGlobal.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET || fromDom.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET,
  };
}

export async function fetchRuntimeCloudinaryConfig(
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  if (typeof fetchImpl !== 'function') return false;
  if (pendingRuntimeConfigPromise) {
    return pendingRuntimeConfigPromise;
  }

  pendingRuntimeConfigPromise = (async () => {
    try {
      const res = await fetchImpl('/api/public-config', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (!res.ok) return false;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.toLowerCase().includes('application/json')) return false;
      const payload = await res.json();
      const cleaned = sanitizeRuntimeEnvObject(payload?.cloudinary);
      if (
        !cleaned.VITE_CLOUDINARY_CLOUD_NAME &&
        !cleaned.VITE_CLOUDINARY_UPLOAD_PRESET &&
        !cleaned.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET
      ) {
        return false;
      }
      const prev = sanitizeRuntimeEnvObject((globalThis as Record<string, unknown>)[RUNTIME_GLOBAL_KEY]);
      (globalThis as Record<string, unknown>)[RUNTIME_GLOBAL_KEY] = {
        ...prev,
        ...cleaned,
      };
      return true;
    } catch {
      return false;
    } finally {
      pendingRuntimeConfigPromise = null;
    }
  })();

  return pendingRuntimeConfigPromise;
}

function getDefaultClientEnv(): Record<string, any> {
  const runtimeEnv = readInjectedRuntimeClientEnv();
  let buildEnv: Record<string, any> = {};
  try {
    if (import.meta.env) {
      buildEnv = {
        VITE_CLOUDINARY_CLOUD_NAME: import.meta.env.VITE_CLOUDINARY_CLOUD_NAME,
        VITE_CLOUDINARY_UPLOAD_PRESET: import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET,
        VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET: import.meta.env.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET,
      };
    }
  } catch {
    buildEnv = {};
  }

  const pick = (key: keyof RuntimeCloudinaryEnvValues): string | undefined => {
    const buildVal = typeof buildEnv[key] === 'string' ? buildEnv[key].trim() : '';
    if (buildVal) return buildVal;
    const runtimeVal = typeof runtimeEnv[key] === 'string' ? runtimeEnv[key].trim() : '';
    return runtimeVal || undefined;
  };

  return {
    VITE_CLOUDINARY_CLOUD_NAME: pick('VITE_CLOUDINARY_CLOUD_NAME'),
    VITE_CLOUDINARY_UPLOAD_PRESET: pick('VITE_CLOUDINARY_UPLOAD_PRESET'),
    VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET: pick('VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET'),
  };
}

/**
 * Resolves optional Cloudinary direct-upload configuration from Vite client env.
 * Uses ONLY non-secret public identifiers (`VITE_CLOUDINARY_CLOUD_NAME` and `VITE_CLOUDINARY_UPLOAD_PRESET`).
 */
export function resolveCloudinaryUploadConfig(
  env: Record<string, any> = getDefaultClientEnv()
): CloudinaryUploadConfig {
  const rawCloudName = String(env?.VITE_CLOUDINARY_CLOUD_NAME || '').trim();
  const rawUploadPreset = String(env?.VITE_CLOUDINARY_UPLOAD_PRESET || '').trim();

  const cloudValid = SAFE_CLOUD_NAME_REGEX.test(rawCloudName);
  const presetValid = SAFE_PRESET_NAME_REGEX.test(rawUploadPreset);
  const configured = cloudValid && presetValid;

  return {
    configured,
    cloudName: configured ? rawCloudName : '',
    uploadPreset: configured ? rawUploadPreset : '',
    uploadEndpoint: configured
      ? `https://api.cloudinary.com/v1_1/${encodeURIComponent(rawCloudName)}/image/upload`
      : '',
  };
}

/**
 * Resolves optional Cloudinary direct video upload configuration from Vite client env.
 * Uses ONLY non-secret public identifiers (`VITE_CLOUDINARY_CLOUD_NAME` and `VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET`)
 * and strictly targets Cloudinary's `/video/upload` endpoint (never `/image/upload`).
 */
export function resolveCloudinaryVideoUploadConfig(
  env: Record<string, any> = getDefaultClientEnv()
): CloudinaryUploadConfig {
  const rawCloudName = String(env?.VITE_CLOUDINARY_CLOUD_NAME || '').trim();
  const rawVideoPreset = String(env?.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET || '').trim();

  const cloudValid = SAFE_CLOUD_NAME_REGEX.test(rawCloudName);
  const presetValid = SAFE_PRESET_NAME_REGEX.test(rawVideoPreset);
  const configured = cloudValid && presetValid;

  return {
    configured,
    cloudName: configured ? rawCloudName : '',
    uploadPreset: configured ? rawVideoPreset : '',
    uploadEndpoint: configured
      ? `https://api.cloudinary.com/v1_1/${encodeURIComponent(rawCloudName)}/video/upload`
      : '',
  };
}

export function getImageExtension(fileName: string): string {
  const base = String(fileName || '').split(/[/\\]/).pop() || '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return '';
  return base.slice(dotIdx + 1).toLowerCase();
}

function isMimeCompatibleWithExtension(mimeType: string, ext: string): boolean {
  if (ext === 'jpg' || ext === 'jpeg') {
    return mimeType === 'image/jpeg' || mimeType === 'image/jpg';
  }
  if (ext === 'png') {
    return mimeType === 'image/png';
  }
  if (ext === 'webp') {
    return mimeType === 'image/webp';
  }
  return false;
}

export function validateProductImageFileMetadata(
  file: Pick<ProductImageFileLike, 'name' | 'type' | 'size'>
): { valid: boolean; code?: string; error?: string } {
  if (!file) {
    return {
      valid: false,
      code: 'INVALID_FILE',
      error: 'Please select an image file to upload.',
    };
  }

  const ext = getImageExtension(file.name);
  if (!ext || !ALLOWED_PRODUCT_IMAGE_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      code: 'INVALID_FILE_EXTENSION',
      error: 'Only JPG, JPEG, PNG, and WebP image files are supported.',
    };
  }

  const normalizedMime = String(file.type || '').toLowerCase().trim();
  if (!ALLOWED_PRODUCT_IMAGE_MIME_TYPES.has(normalizedMime)) {
    return {
      valid: false,
      code: 'INVALID_FILE_MIME',
      error: `Unsupported image type${normalizedMime ? ` (${normalizedMime})` : ''}. Please choose a JPG, PNG, or WebP photo.`,
    };
  }

  if (!isMimeCompatibleWithExtension(normalizedMime, ext)) {
    return {
      valid: false,
      code: 'MIME_EXTENSION_MISMATCH',
      error: `File extension (.${ext}) does not match image MIME type (${normalizedMime}).`,
    };
  }

  if (typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size <= 0) {
    return {
      valid: false,
      code: 'INVALID_FILE_SIZE',
      error: 'The selected image file appears to be empty or corrupted.',
    };
  }

  if (file.size > MAX_PRODUCT_IMAGE_BYTES) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
    return {
      valid: false,
      code: 'FILE_TOO_LARGE',
      error: `Image size (${sizeMb} MB) exceeds the ${MAX_PRODUCT_IMAGE_MB} MB maximum limit.`,
    };
  }

  return { valid: true };
}

export function verifyProductImageMagicBytes(bytes: Uint8Array, mimeType: string): boolean {
  const normalizedMime = String(mimeType || '').toLowerCase().trim();
  if (bytes.length < 4) return false;

  if (normalizedMime === 'image/jpeg' || normalizedMime === 'image/jpg') {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (normalizedMime === 'image/png') {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    );
  }
  if (normalizedMime === 'image/webp') {
    if (bytes.length < 12) return false;
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    return riff === 'RIFF' && webp === 'WEBP';
  }
  return false;
}

export async function validateProductImageFile(
  file: ProductImageFileLike
): Promise<{ valid: boolean; code?: string; error?: string }> {
  const metaCheck = validateProductImageFileMetadata(file);
  if (!metaCheck.valid) {
    return metaCheck;
  }

  try {
    let headerBuffer: ArrayBuffer | null = null;
    if (typeof file.slice === 'function') {
      const sliced = file.slice(0, 16);
      if (sliced && typeof sliced.arrayBuffer === 'function') {
        headerBuffer = await sliced.arrayBuffer();
      }
    } else if (typeof file.arrayBuffer === 'function') {
      headerBuffer = await file.arrayBuffer();
    }

    if (headerBuffer) {
      const bytes = new Uint8Array(headerBuffer);
      if (!verifyProductImageMagicBytes(bytes, file.type)) {
        return {
          valid: false,
          code: 'INVALID_IMAGE_SIGNATURE',
          error: 'File content does not appear to be a valid JPG, PNG, or WebP image.',
        };
      }
    }
  } catch {
    return {
      valid: false,
      code: 'FILE_READ_FAILED',
      error: 'Unable to read the selected image file. Please try selecting it again.',
    };
  }

  return { valid: true };
}

export function validateCloudinarySecureUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') {
    throw new ProductImageUploadError(
      'INVALID_RESPONSE_URL',
      'Image upload succeeded, but Cloudinary did not return a valid HTTPS URL.'
    );
  }

  const trimmed = rawUrl.trim();
  if (!isValidHttpImageUrl(trimmed)) {
    throw new ProductImageUploadError(
      'INVALID_RESPONSE_URL',
      'Returned Cloudinary image URL exceeds limits or is invalid.'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProductImageUploadError(
      'INVALID_RESPONSE_URL',
      'Returned Cloudinary image URL could not be parsed.'
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new ProductImageUploadError(
      'INVALID_RESPONSE_URL',
      'Returned product image URL must use HTTPS.'
    );
  }

  return trimmed;
}

export function buildUnsignedUploadFormData(
  file: ProductImageFileLike,
  uploadPreset: string
): FormData {
  // Unsigned preset upload: ONLY send file + upload_preset (never api_key, api_secret, signature, or custom public_id)
  const formData = new FormData();
  formData.append('file', file as unknown as Blob, file.name);
  formData.append('upload_preset', uploadPreset);
  return formData;
}

export function buildCloudinaryUploadErrorMessage(
  status: number,
  remoteMsg: string,
  config: Pick<CloudinaryUploadConfig, 'cloudName' | 'uploadPreset'>,
  mediaLabel: 'image' | 'video'
): string {
  const cleanedRemote = String(remoteMsg || '').trim();
  if (status === 401 || /unknown api key/i.test(cleanedRemote)) {
    return (
      `Cloudinary rejected the ${mediaLabel} upload for cloud "${config.cloudName}" ` +
      `(HTTP ${status || 401}: Unknown API key). Unsigned uploads do not use a frontend API key — ` +
      `verify VITE_CLOUDINARY_CLOUD_NAME matches your exact Cloudinary Cloud Name and that preset "${config.uploadPreset}" is set to Unsigned.`
    );
  }
  if (cleanedRemote) {
    return cleanedRemote;
  }
  return `${mediaLabel === 'video' ? 'Video' : 'Image'} upload failed with status ${status}.`;
}

const defaultXhrTransport: CloudinaryUploadTransport = ({
  endpoint,
  uploadPreset,
  file,
  onProgress,
  signal,
  timeoutMs,
}) => {
  return new Promise((resolve, reject) => {
    if (typeof XMLHttpRequest === 'undefined') {
      reject(
        new ProductImageUploadError(
          'TRANSPORT_UNAVAILABLE',
          'Browser upload transport is unavailable in this environment.'
        )
      );
      return;
    }

    if (signal?.aborted) {
      reject(new ProductImageUploadError('UPLOAD_CANCELLED', 'Upload was cancelled.'));
      return;
    }

    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      xhr.abort();
      reject(new ProductImageUploadError('UPLOAD_CANCELLED', 'Upload was cancelled.'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.open('POST', endpoint, true);
    xhr.timeout = timeoutMs;

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0 && onProgress) {
        const pct = Math.min(99, Math.max(1, Math.round((evt.loaded / evt.total) * 100)));
        onProgress(pct);
      }
    };

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      let parsedBody: any = null;
      try {
        parsedBody = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        parsedBody = null;
      }
      resolve({ status: xhr.status, body: parsedBody });
    };

    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new ProductImageUploadError(
          'NETWORK_ERROR',
          'Network connection was interrupted while uploading. Please try again.'
        )
      );
    };

    xhr.ontimeout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new ProductImageUploadError(
          'UPLOAD_TIMEOUT',
          'Upload timed out. Please check your connection and try again.'
        )
      );
    };

    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ProductImageUploadError('UPLOAD_CANCELLED', 'Upload was cancelled.'));
    };

    const formData = buildUnsignedUploadFormData(file, uploadPreset);
    xhr.send(formData);
  });
};

export async function uploadProductImageToCloudinary(
  file: ProductImageFileLike,
  options?: {
    env?: Record<string, any>;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
    transport?: CloudinaryUploadTransport;
    timeoutMs?: number;
  }
): Promise<CloudinaryUploadResponse> {
  const config = resolveCloudinaryUploadConfig(options?.env);
  if (!config.configured) {
    throw new ProductImageUploadError(
      'CLOUDINARY_NOT_CONFIGURED',
      'Direct image upload is disabled until Cloudinary configuration is supplied.'
    );
  }

  const validation = await validateProductImageFile(file);
  if (!validation.valid) {
    throw new ProductImageUploadError(
      validation.code || 'INVALID_IMAGE_FILE',
      validation.error || 'Selected image file is invalid.'
    );
  }

  if (options?.signal?.aborted) {
    throw new ProductImageUploadError('UPLOAD_CANCELLED', 'Image upload was cancelled.');
  }

  options?.onProgress?.(5);

  const transport = options?.transport || defaultXhrTransport;
  const timeoutMs = options?.timeoutMs ?? 60_000;

  let res: { status: number; body: any };
  try {
    res = await transport({
      endpoint: config.uploadEndpoint,
      cloudName: config.cloudName,
      uploadPreset: config.uploadPreset,
      file,
      onProgress: options?.onProgress,
      signal: options?.signal,
      timeoutMs,
    });
  } catch (err: any) {
    if (err instanceof ProductImageUploadError) {
      throw err;
    }
    throw new ProductImageUploadError(
      'NETWORK_ERROR',
      err?.message || 'Network interruption during image upload.'
    );
  }

  if (res.status < 200 || res.status >= 300) {
    const rawRemoteMsg =
      typeof res.body?.error?.message === 'string' ? res.body.error.message : '';
    const message = buildCloudinaryUploadErrorMessage(
      res.status,
      rawRemoteMsg,
      config,
      'image'
    );
    throw new ProductImageUploadError('CLOUDINARY_UPLOAD_FAILED', message);
  }

  const secureUrl = validateCloudinarySecureUrl(res.body?.secure_url);
  options?.onProgress?.(100);

  return {
    secureUrl,
    bytes: typeof res.body?.bytes === 'number' ? res.body.bytes : undefined,
    format: typeof res.body?.format === 'string' ? res.body.format : undefined,
    width: typeof res.body?.width === 'number' ? res.body.width : undefined,
    height: typeof res.body?.height === 'number' ? res.body.height : undefined,
  };
}

function isVideoMimeCompatibleWithExtension(mimeType: string, ext: string): boolean {
  if (ext === 'mp4') {
    return mimeType === 'video/mp4';
  }
  if (ext === 'm4v') {
    return mimeType === 'video/x-m4v' || mimeType === 'video/mp4';
  }
  if (ext === 'webm') {
    return mimeType === 'video/webm';
  }
  if (ext === 'mov') {
    return mimeType === 'video/quicktime' || mimeType === 'video/mp4';
  }
  return false;
}

export function validateProductVideoFileMetadata(
  file: Pick<ProductImageFileLike, 'name' | 'type' | 'size'>
): { valid: boolean; code?: string; error?: string } {
  if (!file) {
    return {
      valid: false,
      code: 'INVALID_FILE',
      error: 'Please select a video file to upload.',
    };
  }

  const ext = getImageExtension(file.name);
  if (!ext || !ALLOWED_PRODUCT_VIDEO_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      code: 'INVALID_FILE_EXTENSION',
      error: 'Only MP4, WebM, MOV, and M4V video files are supported.',
    };
  }

  const normalizedMime = String(file.type || '').toLowerCase().trim();
  if (!ALLOWED_PRODUCT_VIDEO_MIME_TYPES.has(normalizedMime)) {
    return {
      valid: false,
      code: 'INVALID_FILE_MIME',
      error: `Unsupported video type${normalizedMime ? ` (${normalizedMime})` : ''}. Please choose an MP4, WebM, or MOV video.`,
    };
  }

  if (!isVideoMimeCompatibleWithExtension(normalizedMime, ext)) {
    return {
      valid: false,
      code: 'MIME_EXTENSION_MISMATCH',
      error: `File extension (.${ext}) does not match video MIME type (${normalizedMime}).`,
    };
  }

  if (typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size <= 0) {
    return {
      valid: false,
      code: 'INVALID_FILE_SIZE',
      error: 'The selected video file appears to be empty or corrupted.',
    };
  }

  if (file.size > MAX_PRODUCT_VIDEO_BYTES) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
    return {
      valid: false,
      code: 'FILE_TOO_LARGE',
      error: `Video size (${sizeMb} MB) exceeds the ${MAX_PRODUCT_VIDEO_MB} MB maximum limit.`,
    };
  }

  return { valid: true };
}

export function verifyProductVideoMagicBytes(bytes: Uint8Array, mimeType: string): boolean {
  const normalizedMime = String(mimeType || '').toLowerCase().trim();
  if (bytes.length < 8) return false;

  if (normalizedMime === 'video/webm') {
    return (
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  }

  if (
    normalizedMime === 'video/mp4' ||
    normalizedMime === 'video/x-m4v' ||
    normalizedMime === 'video/quicktime'
  ) {
    const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (normalizedMime === 'video/quicktime') {
      return (
        boxType === 'ftyp' ||
        boxType === 'moov' ||
        boxType === 'mdat' ||
        boxType === 'wide' ||
        boxType === 'free' ||
        boxType === 'skip'
      );
    }
    return boxType === 'ftyp';
  }

  return false;
}

export async function validateProductVideoFile(
  file: ProductImageFileLike
): Promise<{ valid: boolean; code?: string; error?: string }> {
  const metaCheck = validateProductVideoFileMetadata(file);
  if (!metaCheck.valid) {
    return metaCheck;
  }

  try {
    let headerBuffer: ArrayBuffer | null = null;
    if (typeof file.slice === 'function') {
      const sliced = file.slice(0, 16);
      if (sliced && typeof sliced.arrayBuffer === 'function') {
        headerBuffer = await sliced.arrayBuffer();
      }
    } else if (typeof file.arrayBuffer === 'function') {
      headerBuffer = await file.arrayBuffer();
    }

    if (headerBuffer) {
      const bytes = new Uint8Array(headerBuffer);
      if (!verifyProductVideoMagicBytes(bytes, file.type)) {
        return {
          valid: false,
          code: 'INVALID_VIDEO_SIGNATURE',
          error: 'File content does not appear to be a valid MP4, WebM, or MOV video.',
        };
      }
    }
  } catch {
    return {
      valid: false,
      code: 'FILE_READ_FAILED',
      error: 'Unable to read the selected video file. Please try selecting it again.',
    };
  }

  return { valid: true };
}

export async function uploadProductVideoToCloudinary(
  file: ProductImageFileLike,
  options?: {
    env?: Record<string, any>;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
    transport?: CloudinaryUploadTransport;
    timeoutMs?: number;
  }
): Promise<CloudinaryUploadResponse> {
  const config = resolveCloudinaryVideoUploadConfig(options?.env);
  if (!config.configured) {
    throw new ProductImageUploadError(
      'CLOUDINARY_VIDEO_NOT_CONFIGURED',
      'Direct video upload is disabled until VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET is supplied.'
    );
  }

  if (!config.uploadEndpoint.endsWith('/video/upload') || config.uploadEndpoint.includes('/image/upload')) {
    throw new ProductImageUploadError(
      'INVALID_VIDEO_ENDPOINT',
      'Video uploads must use Cloudinary video upload endpoint.'
    );
  }

  const validation = await validateProductVideoFile(file);
  if (!validation.valid) {
    throw new ProductImageUploadError(
      validation.code || 'INVALID_VIDEO_FILE',
      validation.error || 'Selected video file is invalid.'
    );
  }

  if (options?.signal?.aborted) {
    throw new ProductImageUploadError('UPLOAD_CANCELLED', 'Video upload was cancelled.');
  }

  options?.onProgress?.(5);

  const transport = options?.transport || defaultXhrTransport;
  const timeoutMs = options?.timeoutMs ?? 180_000;

  let res: { status: number; body: any };
  try {
    res = await transport({
      endpoint: config.uploadEndpoint,
      cloudName: config.cloudName,
      uploadPreset: config.uploadPreset,
      file,
      onProgress: options?.onProgress,
      signal: options?.signal,
      timeoutMs,
    });
  } catch (err: any) {
    if (err instanceof ProductImageUploadError) {
      throw err;
    }
    throw new ProductImageUploadError(
      'NETWORK_ERROR',
      err?.message || 'Network interruption during video upload.'
    );
  }

  if (res.status < 200 || res.status >= 300) {
    const rawRemoteMsg =
      typeof res.body?.error?.message === 'string' ? res.body.error.message : '';
    const message = buildCloudinaryUploadErrorMessage(
      res.status,
      rawRemoteMsg,
      config,
      'video'
    );
    throw new ProductImageUploadError('CLOUDINARY_UPLOAD_FAILED', message);
  }

  const secureUrl = validateCloudinarySecureUrl(res.body?.secure_url);
  options?.onProgress?.(100);

  return {
    secureUrl,
    bytes: typeof res.body?.bytes === 'number' ? res.body.bytes : undefined,
    format: typeof res.body?.format === 'string' ? res.body.format : undefined,
    width: typeof res.body?.width === 'number' ? res.body.width : undefined,
    height: typeof res.body?.height === 'number' ? res.body.height : undefined,
    duration: typeof res.body?.duration === 'number' ? res.body.duration : undefined,
  };
}
