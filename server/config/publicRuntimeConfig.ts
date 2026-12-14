export const RUNTIME_CONFIG_SCRIPT_ID = 'apaibay-runtime-config';

const SAFE_CLOUD_NAME_REGEX = /^[a-z0-9_-]{2,80}$/i;
const SAFE_PRESET_NAME_REGEX = /^[a-z0-9._-]{1,120}$/i;

export interface PublicCloudinaryRuntimeConfig {
  VITE_CLOUDINARY_CLOUD_NAME?: string;
  VITE_CLOUDINARY_UPLOAD_PRESET?: string;
  VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET?: string;
}

/**
 * Extracts ONLY validated, non-secret public Cloudinary identifiers from server runtime env.
 * Never reads or exposes API keys, API secrets, signatures, or private server credentials.
 */
export function getPublicCloudinaryRuntimeConfig(
  env: Record<string, string | undefined> = process.env
): PublicCloudinaryRuntimeConfig {
  const result: PublicCloudinaryRuntimeConfig = {};

  const cloudName = String(env.VITE_CLOUDINARY_CLOUD_NAME || '').trim();
  if (SAFE_CLOUD_NAME_REGEX.test(cloudName)) {
    result.VITE_CLOUDINARY_CLOUD_NAME = cloudName;
  }

  const imagePreset = String(env.VITE_CLOUDINARY_UPLOAD_PRESET || '').trim();
  if (SAFE_PRESET_NAME_REGEX.test(imagePreset)) {
    result.VITE_CLOUDINARY_UPLOAD_PRESET = imagePreset;
  }

  const videoPreset = String(env.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET || '').trim();
  if (SAFE_PRESET_NAME_REGEX.test(videoPreset)) {
    result.VITE_CLOUDINARY_VIDEO_UPLOAD_PRESET = videoPreset;
  }

  return result;
}

export function serializePublicRuntimeConfig(
  env: Record<string, string | undefined> = process.env
): string {
  const safeConfig = getPublicCloudinaryRuntimeConfig(env);
  return JSON.stringify(safeConfig)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderPublicRuntimeConfigScriptTag(
  env: Record<string, string | undefined> = process.env
): string {
  return `<script id="${RUNTIME_CONFIG_SCRIPT_ID}" type="application/json">${serializePublicRuntimeConfig(env)}</script>`;
}

const EXISTING_SCRIPT_REGEX = new RegExp(
  `<script\\b[^>]*id=["']${RUNTIME_CONFIG_SCRIPT_ID}["'][^>]*>[\\s\\S]*?<\\/script>`,
  'gi'
);

export function injectPublicRuntimeConfigIntoHtml(
  html: string,
  env: Record<string, string | undefined> = process.env
): string {
  const scriptTag = renderPublicRuntimeConfigScriptTag(env);
  const cleanedHtml = html.replace(EXISTING_SCRIPT_REGEX, '');

  if (/<\/head>/i.test(cleanedHtml)) {
    return cleanedHtml.replace(/<\/head>/i, `  ${scriptTag}\n  </head>`);
  }
  if (/<\/body>/i.test(cleanedHtml)) {
    return cleanedHtml.replace(/<\/body>/i, `  ${scriptTag}\n  </body>`);
  }
  return `${scriptTag}\n${cleanedHtml}`;
}
