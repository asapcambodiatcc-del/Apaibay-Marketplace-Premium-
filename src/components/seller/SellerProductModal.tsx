import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X, Package, AlertTriangle, Upload, CheckCircle2, Loader2, Trash2 } from 'lucide-react';
import { Product } from '../../types';
import { SellerProductPayload } from '../../services/sellerClient';
import { isValidHttpImageUrl, validateProductFormInput } from './sellerUtils';
import {
  PRODUCT_IMAGE_ACCEPT_ATTRIBUTE,
  resolveCloudinaryUploadConfig,
  uploadProductImageToCloudinary,
  validateProductImageFile,
} from '../../services/productImageUploadService';

type UploadTarget = 'primary' | 'secondary' | 'gallery';

interface SlotUploadState {
  status: 'idle' | 'uploading' | 'success' | 'error';
  progress: number;
  message?: string;
  localPreviewUrl?: string;
}

const INITIAL_SLOT_STATE: SlotUploadState = {
  status: 'idle',
  progress: 0,
};

interface SellerProductModalProps {
  isOpen: boolean;
  mode: 'create' | 'edit';
  storeName: string;
  initialProduct?: Product | null;
  onClose: () => void;
  onSubmit: (payload: SellerProductPayload) => Promise<void>;
}

const DEFAULT_FALLBACK_IMAGE = 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=800';

const PRODUCT_CATEGORIES = [
  { value: 'electronics', label: 'Electronics' },
  { value: 'fashion', label: 'Fashion' },
  { value: 'home-kitchen', label: 'Home & Kitchen' },
  { value: 'beauty', label: 'Beauty & Personal Care' },
  { value: 'sports', label: 'Sports & Outdoors' },
  { value: 'gaming', label: 'Gaming & VR' },
  { value: 'automotive', label: 'Automotive & Tools' },
  { value: 'books', label: 'Books & Stationery' },
  { value: 'groceries', label: 'Groceries & Gourmet' },
  { value: 'handcrafts', label: 'Artisanal & Crafts' },
];

export const SellerProductModal: React.FC<SellerProductModalProps> = ({
  isOpen,
  mode,
  storeName,
  initialProduct,
  onClose,
  onSubmit,
}) => {
  const [name, setName] = useState('');
  const [status, setStatus] = useState<'active' | 'draft'>('active');
  const [price, setPrice] = useState('');
  const [originalPrice, setOriginalPrice] = useState('');
  const [category, setCategory] = useState('electronics');
  const [brand, setBrand] = useState('');
  const [sku, setSku] = useState('');
  const [stock, setStock] = useState('25');
  const [image, setImage] = useState(DEFAULT_FALLBACK_IMAGE);
  const [secondaryImage, setSecondaryImage] = useState('');
  const [galleryText, setGalleryText] = useState('');
  const [description, setDescription] = useState('');
  const [featuresText, setFeaturesText] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [secondaryPreviewFailed, setSecondaryPreviewFailed] = useState(false);
  const [uploadStates, setUploadStates] = useState<Record<UploadTarget, SlotUploadState>>({
    primary: INITIAL_SLOT_STATE,
    secondary: INITIAL_SLOT_STATE,
    gallery: INITIAL_SLOT_STATE,
  });

  const primaryInputRef = useRef<HTMLInputElement | null>(null);
  const secondaryInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllersRef = useRef<Record<UploadTarget, AbortController | null>>({
    primary: null,
    secondary: null,
    gallery: null,
  });
  const previewUrlsRef = useRef<Record<UploadTarget, string | undefined>>({
    primary: undefined,
    secondary: undefined,
    gallery: undefined,
  });

  const cloudinaryConfig = resolveCloudinaryUploadConfig();

  const revokePreviewUrl = useCallback((target: UploadTarget) => {
    const existing = previewUrlsRef.current[target];
    if (existing) {
      try {
        URL.revokeObjectURL(existing);
      } catch {
        // ignore in non-DOM test environments
      }
      previewUrlsRef.current[target] = undefined;
    }
  }, []);

  const abortAllUploads = useCallback(() => {
    (['primary', 'secondary', 'gallery'] as UploadTarget[]).forEach((target) => {
      const ctrl = abortControllersRef.current[target];
      if (ctrl) {
        ctrl.abort();
        abortControllersRef.current[target] = null;
      }
      revokePreviewUrl(target);
    });
  }, [revokePreviewUrl]);

  useEffect(() => {
    return () => {
      abortAllUploads();
    };
  }, [abortAllUploads]);

  useEffect(() => {
    if (!isOpen) {
      abortAllUploads();
      return;
    }
    abortAllUploads();
    setFormError(null);
    setPreviewFailed(false);
    setSecondaryPreviewFailed(false);
    setUploadStates({
      primary: INITIAL_SLOT_STATE,
      secondary: INITIAL_SLOT_STATE,
      gallery: INITIAL_SLOT_STATE,
    });

    if (mode === 'edit' && initialProduct) {
      setName(initialProduct.name || '');
      setStatus(initialProduct.status === 'draft' ? 'draft' : 'active');
      setPrice(typeof initialProduct.price === 'number' ? String(initialProduct.price) : '');
      setOriginalPrice(
        typeof initialProduct.originalPrice === 'number' ? String(initialProduct.originalPrice) : ''
      );
      setCategory(initialProduct.category || 'electronics');
      setBrand(initialProduct.brand || storeName || '');
      setSku(initialProduct.sku || '');
      const initialStock =
        typeof initialProduct.stock === 'number'
          ? initialProduct.stock
          : typeof initialProduct.stockCount === 'number'
          ? initialProduct.stockCount
          : 25;
      setStock(String(initialStock));
      setImage(initialProduct.image || DEFAULT_FALLBACK_IMAGE);
      setSecondaryImage(initialProduct.secondaryImage || '');
      setGalleryText(Array.isArray(initialProduct.gallery) ? initialProduct.gallery.join('\n') : '');
      setDescription(initialProduct.description || '');
      setFeaturesText(Array.isArray(initialProduct.features) ? initialProduct.features.join('\n') : '');
      setTagsText(Array.isArray(initialProduct.tags) ? initialProduct.tags.join(', ') : '');
    } else {
      setName('');
      setStatus('active');
      setPrice('');
      setOriginalPrice('');
      setCategory('electronics');
      setBrand(storeName || '');
      setSku('');
      setStock('25');
      setImage(DEFAULT_FALLBACK_IMAGE);
      setSecondaryImage('');
      setGalleryText('');
      setDescription('');
      setFeaturesText('');
      setTagsText('');
    }
  }, [isOpen, mode, initialProduct, storeName, abortAllUploads]);

  if (!isOpen) return null;

  const parseGalleryUrls = (): string[] =>
    galleryText
      .split(/[\n,]+/)
      .map((u) => u.trim())
      .filter(Boolean);

  const parseFeatures = (): string[] =>
    featuresText
      .split('\n')
      .map((f) => f.trim())
      .filter(Boolean);

  const parseTags = (): string[] =>
    tagsText
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

  const handleSingleSlotUpload = async (
    target: 'primary' | 'secondary',
    file: File | undefined,
    inputEl: HTMLInputElement | null
  ) => {
    if (inputEl) inputEl.value = '';
    if (!file) return;

    if (!cloudinaryConfig.configured) {
      setUploadStates((prev) => ({
        ...prev,
        [target]: {
          status: 'error',
          progress: 0,
          message: 'Direct image upload is disabled until Cloudinary configuration is added.',
        },
      }));
      return;
    }

    const validation = await validateProductImageFile(file);
    if (!validation.valid) {
      setUploadStates((prev) => ({
        ...prev,
        [target]: {
          status: 'error',
          progress: 0,
          message: validation.error || 'Invalid image file.',
        },
      }));
      return;
    }

    abortControllersRef.current[target]?.abort();
    const controller = new AbortController();
    abortControllersRef.current[target] = controller;

    revokePreviewUrl(target);
    let localObjUrl: string | undefined;
    try {
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        localObjUrl = URL.createObjectURL(file);
        previewUrlsRef.current[target] = localObjUrl;
      }
    } catch {
      localObjUrl = undefined;
    }

    setUploadStates((prev) => ({
      ...prev,
      [target]: {
        status: 'uploading',
        progress: 5,
        message: `Uploading ${file.name}...`,
        localPreviewUrl: localObjUrl,
      },
    }));

    try {
      const result = await uploadProductImageToCloudinary(file, {
        signal: controller.signal,
        onProgress: (pct) => {
          setUploadStates((prev) => ({
            ...prev,
            [target]: {
              ...prev[target],
              status: 'uploading',
              progress: pct,
              message: `Uploading ${file.name} (${pct}%)`,
            },
          }));
        },
      });

      if (target === 'primary') {
        setImage(result.secureUrl);
        setPreviewFailed(false);
      } else {
        setSecondaryImage(result.secureUrl);
        setSecondaryPreviewFailed(false);
      }

      revokePreviewUrl(target);
      setUploadStates((prev) => ({
        ...prev,
        [target]: {
          status: 'success',
          progress: 100,
          message: 'Photo uploaded and HTTPS URL saved.',
        },
      }));
    } catch (err: any) {
      revokePreviewUrl(target);
      const isCancelled = err?.code === 'UPLOAD_CANCELLED';
      setUploadStates((prev) => ({
        ...prev,
        [target]: isCancelled
          ? INITIAL_SLOT_STATE
          : {
              status: 'error',
              progress: 0,
              message: err?.message || 'Image upload failed. You can retry or enter an HTTPS URL.',
            },
      }));
    } finally {
      if (abortControllersRef.current[target] === controller) {
        abortControllersRef.current[target] = null;
      }
    }
  };

  const handleGalleryUpload = async (files: FileList | null, inputEl: HTMLInputElement | null) => {
    const pickedFiles = files ? Array.from(files) : [];
    if (inputEl) inputEl.value = '';
    if (pickedFiles.length === 0) return;

    if (!cloudinaryConfig.configured) {
      setUploadStates((prev) => ({
        ...prev,
        gallery: {
          status: 'error',
          progress: 0,
          message: 'Direct image upload is disabled until Cloudinary configuration is added.',
        },
      }));
      return;
    }

    const existingUrls = parseGalleryUrls();
    const remainingSlots = Math.max(0, 8 - existingUrls.length);
    if (remainingSlots === 0) {
      setUploadStates((prev) => ({
        ...prev,
        gallery: {
          status: 'error',
          progress: 0,
          message: 'Gallery already has the maximum of 8 images. Remove a URL before uploading more.',
        },
      }));
      return;
    }

    const filesToUpload = pickedFiles.slice(0, remainingSlots);
    const skippedCount = pickedFiles.length - filesToUpload.length;

    abortControllersRef.current.gallery?.abort();
    const controller = new AbortController();
    abortControllersRef.current.gallery = controller;

    const uploadedUrls: string[] = [];
    const errors: string[] = [];

    for (let i = 0; i < filesToUpload.length; i++) {
      if (controller.signal.aborted) break;
      const file = filesToUpload[i];
      const prefix = `Uploading photo ${i + 1} of ${filesToUpload.length}`;

      const validation = await validateProductImageFile(file);
      if (!validation.valid) {
        errors.push(`${file.name}: ${validation.error}`);
        continue;
      }

      setUploadStates((prev) => ({
        ...prev,
        gallery: {
          status: 'uploading',
          progress: Math.max(5, Math.round((i / filesToUpload.length) * 100)),
          message: `${prefix}...`,
        },
      }));

      try {
        const res = await uploadProductImageToCloudinary(file, {
          signal: controller.signal,
          onProgress: (pct) => {
            const overallPct = Math.min(
              99,
              Math.round(((i + pct / 100) / filesToUpload.length) * 100)
            );
            setUploadStates((prev) => ({
              ...prev,
              gallery: {
                status: 'uploading',
                progress: overallPct,
                message: `${prefix} (${pct}%)`,
              },
            }));
          },
        });
        if (!existingUrls.includes(res.secureUrl) && !uploadedUrls.includes(res.secureUrl)) {
          uploadedUrls.push(res.secureUrl);
        }
      } catch (err: any) {
        if (err?.code === 'UPLOAD_CANCELLED') {
          break;
        }
        errors.push(`${file.name}: ${err?.message || 'Upload failed'}`);
      }
    }

    if (uploadedUrls.length > 0) {
      const nextGallery = [...existingUrls, ...uploadedUrls].slice(0, 8);
      setGalleryText(nextGallery.join('\n'));
    }

    if (controller.signal.aborted) {
      setUploadStates((prev) => ({ ...prev, gallery: INITIAL_SLOT_STATE }));
    } else if (errors.length > 0) {
      const partialNote =
        uploadedUrls.length > 0 ? `Added ${uploadedUrls.length} photo(s). ` : '';
      setUploadStates((prev) => ({
        ...prev,
        gallery: {
          status: 'error',
          progress: 0,
          message: `${partialNote}${errors[0]}`,
        },
      }));
    } else if (uploadedUrls.length > 0) {
      const skippedNote =
        skippedCount > 0 ? ` (${skippedCount} skipped; max 8 gallery images)` : '';
      setUploadStates((prev) => ({
        ...prev,
        gallery: {
          status: 'success',
          progress: 100,
          message: `Uploaded ${uploadedUrls.length} gallery photo(s)${skippedNote}.`,
        },
      }));
    }

    if (abortControllersRef.current.gallery === controller) {
      abortControllersRef.current.gallery = null;
    }
  };

  const handleCancelUpload = (target: UploadTarget) => {
    const ctrl = abortControllersRef.current[target];
    if (ctrl) {
      ctrl.abort();
      abortControllersRef.current[target] = null;
    }
    revokePreviewUrl(target);
    setUploadStates((prev) => ({ ...prev, [target]: INITIAL_SLOT_STATE }));
  };

  const handleRemoveGalleryUrl = (urlToRemove: string) => {
    const remaining = parseGalleryUrls().filter((u) => u !== urlToRemove);
    setGalleryText(remaining.join('\n'));
  };

  const isAnyUploading =
    uploadStates.primary.status === 'uploading' ||
    uploadStates.secondary.status === 'uploading' ||
    uploadStates.gallery.status === 'uploading';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isAnyUploading) {
      setFormError('Please wait for active image uploads to finish before saving.');
      return;
    }
    setFormError(null);

    const galleryUrls = parseGalleryUrls();
    const features = parseFeatures();
    const tags = parseTags();

    const validationError = validateProductFormInput({
      name,
      price,
      originalPrice,
      category,
      brand,
      sku,
      stock,
      image,
      secondaryImage,
      galleryUrls,
      description,
      features,
      tags,
      status,
    });

    if (validationError) {
      setFormError(validationError);
      return;
    }

    const priceNum = parseFloat(Number(price).toFixed(2));
    const origPriceNum = originalPrice.trim()
      ? parseFloat(Number(originalPrice).toFixed(2))
      : parseFloat((priceNum * 1.2).toFixed(2));
    const stockNum = parseInt(stock, 10);

    const payload: SellerProductPayload = {
      name: name.trim(),
      price: priceNum,
      originalPrice: origPriceNum,
      category: category.trim(),
      brand: brand.trim() || storeName || 'Marketplace Merchant',
      image: image.trim() || DEFAULT_FALLBACK_IMAGE,
      secondaryImage: secondaryImage.trim() || undefined,
      gallery: galleryUrls,
      description: description.trim() || `${storeName || 'Verified Merchant'} official listing.`,
      stock: stockNum,
      sku: sku.trim() || undefined,
      features,
      tags: tags.length > 0 ? tags : [category.trim()],
      status,
    };

    try {
      setSubmitting(true);
      await onSubmit(payload);
    } catch (err: any) {
      setFormError(err?.message || 'Unable to save product listing. Please review your inputs.');
    } finally {
      setSubmitting(false);
    }
  };

  const primaryPreviewSrc =
    uploadStates.primary.localPreviewUrl ||
    (isValidHttpImageUrl(image) && !previewFailed ? image.trim() : '');
  const secondaryPreviewSrc =
    uploadStates.secondary.localPreviewUrl ||
    (isValidHttpImageUrl(secondaryImage) && !secondaryPreviewFailed ? secondaryImage.trim() : '');
  const currentGalleryUrls = parseGalleryUrls();

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl max-w-2xl w-full p-5 sm:p-6 space-y-4 max-h-[92vh] overflow-y-auto shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
          <div>
            <h3 className="font-extrabold text-base text-slate-900 dark:text-white">
              {mode === 'edit' ? 'Edit Product Listing' : 'Add New Product Listing'}
            </h3>
            {mode === 'edit' && initialProduct && (
              <p className="text-[11px] text-slate-400 mt-0.5">
                ID: <span className="font-mono">{initialProduct.id}</span> &bull; Product ID, URL slug, and order history remain preserved.
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close product modal"
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {formError && (
          <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{formError}</span>
          </div>
        )}

        {mode === 'edit' && initialProduct?.status === 'archived' && (
          <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-800 dark:text-amber-300">
            This product is currently <strong>Archived</strong>. Saving changes with status set to <strong>Active</strong> or <strong>Draft</strong> will restore the listing.
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4 text-xs">
          {/* Title & Listing Status */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2 space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">Product Title *</label>
              <input
                type="text"
                required
                maxLength={200}
                placeholder="e.g. Wireless Noise-Cancelling Headphones"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full min-h-[42px] p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-[#ff6a00]"
              />
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">Listing Status</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as 'active' | 'draft')}
                className="w-full min-h-[42px] p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                <option value="active">Active (Live on Storefront)</option>
                <option value="draft">Draft (Hidden from Storefront)</option>
              </select>
            </div>
          </div>

          {/* Pricing & Stock */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">Sale Price ($) *</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required
                placeholder="99.99"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                className="w-full min-h-[42px] p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">Original Price ($)</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                placeholder="129.99"
                value={originalPrice}
                onChange={(e) => setOriginalPrice(e.target.value)}
                className="w-full min-h-[42px] p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">Stock Quantity *</label>
              <input
                type="number"
                min="0"
                step="1"
                required
                value={stock}
                onChange={(e) => setStock(e.target.value)}
                className="w-full min-h-[42px] p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white tabular-nums"
              />
            </div>
          </div>

          {/* Category, Brand & SKU */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">Category *</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full min-h-[42px] p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                {PRODUCT_CATEGORIES.map((cat) => (
                  <option key={cat.value} value={cat.value}>
                    {cat.label}
                  </option>
                ))}
                {!PRODUCT_CATEGORIES.some((c) => c.value === category) && category && (
                  <option value={category}>{category}</option>
                )}
              </select>
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">Brand</label>
              <input
                type="text"
                maxLength={100}
                placeholder={storeName}
                value={brand}
                onChange={(e) => setBrand(e.target.value)}
                className="w-full min-h-[42px] p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">SKU (Optional)</label>
              <input
                type="text"
                maxLength={64}
                placeholder="e.g. APAI-SKU-001"
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                className="w-full min-h-[42px] p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white font-mono"
              />
            </div>
          </div>

          {/* Primary & Secondary Image + Mobile-Friendly Direct Upload */}
          <div className="p-3 sm:p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200/80 dark:border-slate-700/60 space-y-3">
            {!cloudinaryConfig.configured && (
              <div className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300">
                Direct device photo upload is disabled until Cloudinary upload configuration is supplied. Manual HTTPS image URLs remain active below.
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-start">
              <div className="sm:col-span-3 flex sm:flex-col items-center gap-3 sm:gap-2">
                {primaryPreviewSrc ? (
                  <img
                    src={primaryPreviewSrc}
                    alt="Product preview"
                    onError={() => setPreviewFailed(true)}
                    className="w-20 h-20 rounded-2xl object-cover border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shrink-0"
                  />
                ) : (
                  <div className="w-20 h-20 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 flex flex-col items-center justify-center text-slate-400 shrink-0">
                    <Package className="w-6 h-6" />
                    <span className="text-[10px] mt-1">Preview</span>
                  </div>
                )}
                {secondaryPreviewSrc && (
                  <div className="flex items-center gap-1.5">
                    <img
                      src={secondaryPreviewSrc}
                      alt="Secondary hover preview"
                      onError={() => setSecondaryPreviewFailed(true)}
                      className="w-10 h-10 rounded-xl object-cover border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                    />
                    <span className="text-[10px] text-slate-400 sm:hidden">Hover photo</span>
                  </div>
                )}
              </div>

              <div className="sm:col-span-9 space-y-3">
                {/* Primary Image Field + Upload */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="font-bold text-slate-700 dark:text-slate-300">Primary Image URL *</label>
                    {cloudinaryConfig.configured ? (
                      <div className="flex items-center gap-2">
                        <input
                          ref={primaryInputRef}
                          type="file"
                          accept={PRODUCT_IMAGE_ACCEPT_ATTRIBUTE}
                          onChange={(e) =>
                            handleSingleSlotUpload('primary', e.target.files?.[0], primaryInputRef.current)
                          }
                          className="sr-only"
                          aria-label="Upload primary product photo"
                        />
                        {uploadStates.primary.status === 'uploading' ? (
                          <button
                            type="button"
                            onClick={() => handleCancelUpload('primary')}
                            className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 font-bold text-[11px] cursor-pointer"
                          >
                            Cancel Upload
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => primaryInputRef.current?.click()}
                            className="min-h-[44px] sm:min-h-[34px] px-3.5 py-1.5 rounded-xl bg-[#ff6a00]/10 hover:bg-[#ff6a00]/20 text-[#ff6a00] border border-[#ff6a00]/30 font-bold text-[11px] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                          >
                            <Upload className="w-3.5 h-3.5" />
                            <span>Upload Photo</span>
                          </button>
                        )}
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled
                        aria-disabled="true"
                        className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded-xl bg-slate-200/70 dark:bg-slate-800 text-slate-400 border border-slate-200 dark:border-slate-700 font-bold text-[11px] inline-flex items-center gap-1.5 opacity-60 cursor-not-allowed"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload Photo</span>
                      </button>
                    )}
                  </div>

                  <input
                    type="url"
                    placeholder="https://..."
                    value={image}
                    onChange={(e) => {
                      setImage(e.target.value);
                      setPreviewFailed(false);
                    }}
                    className="w-full min-h-[42px] p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  />

                  <p className="text-[10px] text-slate-400">
                    Supports JPG, JPEG, PNG, WebP (max 10 MB) or enter any HTTPS image URL.
                  </p>

                  {uploadStates.primary.status === 'uploading' && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-[#ff6a00] font-semibold">
                        <span className="inline-flex items-center gap-1.5">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>{uploadStates.primary.message}</span>
                        </span>
                        <span className="tabular-nums">{uploadStates.primary.progress}%</span>
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                        <div
                          className="h-full bg-[#ff6a00] transition-all duration-200"
                          style={{ width: `${uploadStates.primary.progress}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {uploadStates.primary.status === 'success' && (
                    <div className="flex items-center gap-1.5 text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span>{uploadStates.primary.message}</span>
                    </div>
                  )}

                  {uploadStates.primary.status === 'error' && (
                    <div className="flex items-start gap-1.5 text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{uploadStates.primary.message}</span>
                    </div>
                  )}
                </div>

                {/* Secondary Image Field + Upload */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="font-bold text-slate-700 dark:text-slate-300">
                      Secondary / Hover Image URL
                    </label>
                    {cloudinaryConfig.configured ? (
                      <div className="flex items-center gap-2">
                        <input
                          ref={secondaryInputRef}
                          type="file"
                          accept={PRODUCT_IMAGE_ACCEPT_ATTRIBUTE}
                          onChange={(e) =>
                            handleSingleSlotUpload('secondary', e.target.files?.[0], secondaryInputRef.current)
                          }
                          className="sr-only"
                          aria-label="Upload secondary product photo"
                        />
                        {uploadStates.secondary.status === 'uploading' ? (
                          <button
                            type="button"
                            onClick={() => handleCancelUpload('secondary')}
                            className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 font-bold text-[11px] cursor-pointer"
                          >
                            Cancel Upload
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => secondaryInputRef.current?.click()}
                            className="min-h-[44px] sm:min-h-[34px] px-3.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 font-bold text-[11px] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                          >
                            <Upload className="w-3.5 h-3.5 text-[#ff6a00]" />
                            <span>Upload Photo</span>
                          </button>
                        )}
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled
                        aria-disabled="true"
                        className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded-xl bg-slate-200/70 dark:bg-slate-800 text-slate-400 border border-slate-200 dark:border-slate-700 font-bold text-[11px] inline-flex items-center gap-1.5 opacity-60 cursor-not-allowed"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload Photo</span>
                      </button>
                    )}
                  </div>

                  <input
                    type="url"
                    placeholder="https://... (optional)"
                    value={secondaryImage}
                    onChange={(e) => {
                      setSecondaryImage(e.target.value);
                      setSecondaryPreviewFailed(false);
                    }}
                    className="w-full min-h-[42px] p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  />

                  {uploadStates.secondary.status === 'uploading' && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[11px] text-[#ff6a00] font-semibold">
                        <span className="inline-flex items-center gap-1.5">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>{uploadStates.secondary.message}</span>
                        </span>
                        <span className="tabular-nums">{uploadStates.secondary.progress}%</span>
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                        <div
                          className="h-full bg-[#ff6a00] transition-all duration-200"
                          style={{ width: `${uploadStates.secondary.progress}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {uploadStates.secondary.status === 'success' && (
                    <div className="flex items-center gap-1.5 text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span>{uploadStates.secondary.message}</span>
                    </div>
                  )}

                  {uploadStates.secondary.status === 'error' && (
                    <div className="flex items-start gap-1.5 text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{uploadStates.secondary.message}</span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Additional Gallery URLs + Multi-Photo Upload */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="font-bold text-slate-700 dark:text-slate-300">
                Additional Gallery Image URLs (One URL per line or comma-separated, max 8)
              </label>
              {cloudinaryConfig.configured ? (
                <div className="flex items-center gap-2">
                  <input
                    ref={galleryInputRef}
                    type="file"
                    multiple
                    accept={PRODUCT_IMAGE_ACCEPT_ATTRIBUTE}
                    onChange={(e) => handleGalleryUpload(e.target.files, galleryInputRef.current)}
                    className="sr-only"
                    aria-label="Upload gallery product photos"
                  />
                  {uploadStates.gallery.status === 'uploading' ? (
                    <button
                      type="button"
                      onClick={() => handleCancelUpload('gallery')}
                      className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 font-bold text-[11px] cursor-pointer"
                    >
                      Cancel Upload
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={currentGalleryUrls.length >= 8}
                      onClick={() => galleryInputRef.current?.click()}
                      className="min-h-[44px] sm:min-h-[34px] px-3.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-45 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 font-bold text-[11px] inline-flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed transition-colors"
                    >
                      <Upload className="w-3.5 h-3.5 text-[#ff6a00]" />
                      <span>Upload Gallery Photos ({currentGalleryUrls.length}/8)</span>
                    </button>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  className="min-h-[44px] sm:min-h-[34px] px-3 py-1.5 rounded-xl bg-slate-200/70 dark:bg-slate-800 text-slate-400 border border-slate-200 dark:border-slate-700 font-bold text-[11px] inline-flex items-center gap-1.5 opacity-60 cursor-not-allowed"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Upload Gallery Photos</span>
                </button>
              )}
            </div>

            <textarea
              rows={2}
              placeholder="https://example.com/angle-1.jpg"
              value={galleryText}
              onChange={(e) => setGalleryText(e.target.value)}
              className="w-full p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            />

            {uploadStates.gallery.status === 'uploading' && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-[#ff6a00] font-semibold">
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>{uploadStates.gallery.message}</span>
                  </span>
                  <span className="tabular-nums">{uploadStates.gallery.progress}%</span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                  <div
                    className="h-full bg-[#ff6a00] transition-all duration-200"
                    style={{ width: `${uploadStates.gallery.progress}%` }}
                  />
                </div>
              </div>
            )}

            {uploadStates.gallery.status === 'success' && (
              <div className="flex items-center gap-1.5 text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>{uploadStates.gallery.message}</span>
              </div>
            )}

            {uploadStates.gallery.status === 'error' && (
              <div className="flex items-start gap-1.5 text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{uploadStates.gallery.message}</span>
              </div>
            )}

            {currentGalleryUrls.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {currentGalleryUrls.map((url, idx) => (
                  <div
                    key={`${url}-${idx}`}
                    className="relative w-14 h-14 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 group"
                  >
                    {isValidHttpImageUrl(url) ? (
                      <img
                        src={url}
                        alt={`Gallery preview ${idx + 1}`}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-rose-500">
                        <AlertTriangle className="w-4 h-4" />
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => handleRemoveGalleryUrl(url)}
                      aria-label={`Remove gallery image ${idx + 1}`}
                      className="absolute top-0.5 right-0.5 w-5 h-5 rounded-full bg-black/70 text-white flex items-center justify-center opacity-90 hover:bg-rose-600 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Description */}
          <div className="space-y-1">
            <label className="font-bold text-slate-700 dark:text-slate-300">Description</label>
            <textarea
              rows={3}
              maxLength={4000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe product craftsmanship, specifications, materials, and warranty..."
              className="w-full p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            />
          </div>

          {/* Key Features & Tags */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">
                Key Features (One per line)
              </label>
              <textarea
                rows={2}
                placeholder={'Bluetooth 5.3\n40-hour battery life'}
                value={featuresText}
                onChange={(e) => setFeaturesText(e.target.value)}
                className="w-full p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">
                Search Tags (Comma-separated)
              </label>
              <textarea
                rows={2}
                placeholder="wireless, audio, headphones"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                className="w-full p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
          </div>

          <div className="pt-2 flex flex-col-reverse sm:flex-row sm:justify-end gap-2 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="min-h-[42px] px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 cursor-pointer disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || isAnyUploading}
              className="min-h-[42px] px-5 py-2.5 rounded-xl bg-[#ff6a00] hover:bg-[#e05d00] text-white font-bold cursor-pointer disabled:opacity-50 shadow-xs transition-colors"
            >
              {isAnyUploading
                ? 'Uploading photo...'
                : submitting
                ? mode === 'edit'
                  ? 'Saving Changes...'
                  : 'Saving Listing...'
                : mode === 'edit'
                ? 'Save Product Changes'
                : status === 'draft'
                ? 'Save as Draft'
                : 'Publish Listing'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
