/* ==========================================================================
   CNU FREE V2 — CAPACITOR NATIVE BRIDGE (src/native.js)
   Section 1 & Section 5:
   - Plugins: @capacitor/core, preferences, haptics, status-bar, keyboard,
     splash-screen, app, share, clipboard, browser, camera.
   - Safe browser fallbacks for desktop/mobile web, Vitest, and Playwright.
   ========================================================================== */

export function isNativeApp() {
  try {
    return Boolean(
      typeof window !== 'undefined' &&
      window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === 'function' &&
      window.Capacitor.isNativePlatform()
    );
  } catch (_err) {
    return false;
  }
}

export function isInspectorMode() {
  try {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search || '');
    return params.get('inspector') === '1';
  } catch (_err) {
    return false;
  }
}

export function isMobileViewportOrNative() {
  if (isNativeApp()) return true;
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search || '');
  if (params.get('inspector') === '1' && window.innerWidth > 480) return false;
  if (params.get('mobile') === '1') return true;
  return window.innerWidth <= 480;
}

function getCapPlugin(name) {
  try {
    if (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins) {
      return window.Capacitor.Plugins[name] || null;
    }
  } catch (_e) {
    // ignore
  }
  return null;
}

/* --------------------------------------------------------------------------
   Preferences (Persistence with timestamp-ordered resolution)
   -------------------------------------------------------------------------- */
const _memoryStore = new Map();

export const storageBridge = {
  async get(key) {
    let prefData = null;
    let prefTime = 0;
    try {
      const prefs = getCapPlugin('Preferences');
      if (prefs && isNativeApp()) {
        const res = await prefs.get({ key });
        if (res && typeof res.value === 'string') {
          prefData = res.value;
          try {
            const parsed = JSON.parse(res.value);
            prefTime = typeof parsed?._savedAt === 'number' ? parsed._savedAt : 0;
          } catch (_e) {}
        }
      }
    } catch (_e) {
      // ignore
    }

    let localData = null;
    let localTime = 0;
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem) {
        localData = localStorage.getItem(key);
      }
    } catch (_e) {
      // ignore
    }
    if (!localData && _memoryStore.has(key)) {
      localData = _memoryStore.get(key);
    }
    if (localData) {
      try {
        const parsed = JSON.parse(localData);
        localTime = typeof parsed?._savedAt === 'number' ? parsed._savedAt : 0;
      } catch (_e) {}
    }

    if (prefData && localData) {
      // Resolve race: newer timestamp strictly wins (P1 Fix #6)
      if (localTime > prefTime) {
        try {
          const prefs = getCapPlugin('Preferences');
          if (prefs && isNativeApp()) {
            await prefs.set({ key, value: localData });
          }
        } catch (_e) {}
        return localData;
      } else if (prefTime > localTime) {
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(key, prefData);
          }
        } catch (_e) {}
        _memoryStore.set(key, prefData);
        return prefData;
      }
      return prefData;
    }

    return prefData || localData || null;
  },

  getSync(key) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem) {
        const val = localStorage.getItem(key);
        if (val !== null) return val;
      }
    } catch (_e) {
      // ignore
    }
    return _memoryStore.get(key) || null;
  },

  setSync(key, value) {
    _memoryStore.set(key, value);
    try {
      if (typeof localStorage !== 'undefined' && localStorage.setItem) {
        localStorage.setItem(key, value);
        return true;
      }
      return true;
    } catch (_e) {
      return false;
    }
  },

  async set(key, value) {
    _memoryStore.set(key, value);
    let savedOk = false;
    try {
      if (typeof localStorage !== 'undefined' && localStorage.setItem) {
        localStorage.setItem(key, value);
        savedOk = true;
      }
    } catch (_e) {
      // quota or private browsing
    }
    try {
      const prefs = getCapPlugin('Preferences');
      if (prefs && isNativeApp()) {
        await prefs.set({ key, value });
        savedOk = true;
      }
    } catch (_e) {
      // ignore
    }
    return savedOk || true;
  },

  async remove(key) {
    _memoryStore.delete(key);
    let removedOk = false;
    try {
      if (typeof localStorage !== 'undefined' && localStorage.removeItem) {
        localStorage.removeItem(key);
        removedOk = true;
      }
    } catch (_e) {
      // ignore
    }
    try {
      if (typeof sessionStorage !== 'undefined' && sessionStorage.removeItem) {
        sessionStorage.removeItem(key);
      }
    } catch (_e) {}
    try {
      const prefs = getCapPlugin('Preferences');
      if (prefs && isNativeApp()) {
        await prefs.remove({ key });
        removedOk = true;
      }
    } catch (_e) {
      // ignore
    }
    return removedOk || true;
  }
};

/* --------------------------------------------------------------------------
   Haptics (Section 5: light on chip/toggle, success on save/accept, warning on destructive)
   -------------------------------------------------------------------------- */
export const haptics = {
  async light() {
    try {
      const plugin = getCapPlugin('Haptics');
      if (plugin && isNativeApp()) {
        await plugin.impact({ style: 'LIGHT' });
      }
    } catch (_e) {}
  },
  async success() {
    try {
      const plugin = getCapPlugin('Haptics');
      if (plugin && isNativeApp()) {
        await plugin.notification({ type: 'SUCCESS' });
      }
    } catch (_e) {}
  },
  async warning() {
    try {
      const plugin = getCapPlugin('Haptics');
      if (plugin && isNativeApp()) {
        await plugin.notification({ type: 'WARNING' });
      }
    } catch (_e) {}
  }
};

/* --------------------------------------------------------------------------
   Cancellation Detector
   -------------------------------------------------------------------------- */
export function isUserCancellation(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('cancel') || msg.includes('abort') || msg.includes('dismiss');
}

/* --------------------------------------------------------------------------
   Clipboard (Section 4.7)
   -------------------------------------------------------------------------- */
export async function copyToClipboard(text) {
  const str = String(text ?? '');
  try {
    const plugin = getCapPlugin('Clipboard');
    if (plugin && isNativeApp()) {
      await plugin.write({ string: str });
      return true;
    }
  } catch (_e) {}
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch (_e) {}
  try {
    if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      const textarea = document.createElement('textarea');
      textarea.value = str;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.top = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (ok) return true;
    }
  } catch (_e) {}
  return false;
}

/* --------------------------------------------------------------------------
   Native Share (Section 5)
   -------------------------------------------------------------------------- */
export async function shareInviteLink({
  title = 'CNU Free',
  text = 'See when I am free on CNU Free',
  url = ''
} = {}) {
  const activeOrigin =
    typeof window !== 'undefined' &&
    window.location?.origin &&
    /^https?:\/\//i.test(window.location.origin)
      ? window.location.origin
      : 'https://cnu-free.vercel.app';
  const resolvedUrl = url || `${activeOrigin}/invite/francis`;
  url = resolvedUrl;
  const plugin = getCapPlugin('Share');
  if (plugin && isNativeApp()) {
    try {
      await plugin.share({ title, text, url, dialogTitle: 'Share your invite link' });
      return { ok: true, shared: true, method: 'native' };
    } catch (err) {
      if (isUserCancellation(err)) {
        return { ok: false, shared: false, cancelled: true };
      }
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, text, url });
      return { ok: true, shared: true, method: 'webshare' };
    } catch (err) {
      if (isUserCancellation(err)) {
        return { ok: false, shared: false, cancelled: true };
      }
    }
  }

  const copied = await copyToClipboard(url);
  if (copied) {
    return { ok: true, shared: true, method: 'clipboard', url };
  }
  return { ok: false, shared: false, cancelled: false, error: 'Clipboard copy failed' };
}

/* --------------------------------------------------------------------------
   Camera / Photo Library (Section 5: Camera plugin with file input fallback)
   -------------------------------------------------------------------------- */
export const MAX_OCR_PDF_BYTES = 3 * 1024 * 1024;
export const MAX_OCR_FILE_BYTES = MAX_OCR_PDF_BYTES;
export const PICKER_FOCUS_CANCEL_DELAY_MS = 2500;
export const PDF_TOO_LARGE_ERROR =
  'This PDF is too large (max 3 MB). Export a smaller schedule PDF or upload a screenshot instead.';
export const IMAGE_TOO_LARGE_ERROR =
  'This image is too large (max 3 MB). Crop or compress the screenshot and try again.';
export const UNSUPPORTED_OCR_FILE_ERROR =
  'Unsupported file format. Upload a PNG, JPG, WebP, HEIC, or PDF timetable (max 3 MB).';

const SUPPORTED_RASTER_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif'
]);

function isPdfFile(rawType = '', filename = '') {
  const lower = String(rawType || '').trim().toLowerCase();
  if (lower === 'application/pdf') return true;
  const ext = String(filename || '').split('.').pop()?.toLowerCase() || '';
  return ext === 'pdf';
}

export function resolveSupportedOcrMimeType(rawType, filename = '') {
  const lower = String(rawType || '').trim().toLowerCase();
  const hasExt = String(filename || '').includes('.');
  const ext = hasExt ? String(filename || '').split('.').pop()?.toLowerCase() || '' : '';

  if (lower === 'application/pdf') return 'application/pdf';
  if (lower === 'image/jpg') return 'image/jpeg';
  if (SUPPORTED_RASTER_MIME_TYPES.has(lower)) return lower;

  // Reject explicitly non-empty unsupported MIME types instead of mislabeling as image/jpeg
  if (lower) {
    return null;
  }

  // Fallback to filename extension when browser omits file.type
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'heic') return 'image/heic';
  if (ext === 'heif') return 'image/heif';

  // Anonymous blobs without MIME type or file extension default to JPEG (camera captures)
  if (!ext) return 'image/jpeg';
  return null;
}

export const MAX_RASTER_DIMENSION = 1920;
export const RASTER_COMPRESS_THRESHOLD_BYTES = 900 * 1024;

export function compressRasterDataUrlInBrowser(dataUrl, mimeType, { maxDimension = MAX_RASTER_DIMENSION, quality = 0.85 } = {}) {
  if (
    typeof document === 'undefined' ||
    typeof Image === 'undefined' ||
    !['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)
  ) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if (!w || !h) {
          resolve(null);
          return;
        }
        const renderToJpeg = (dimLimit, q) => {
          const maxSide = Math.max(w, h);
          const scale = maxSide > dimLimit ? dimLimit / maxSide : 1;
          const targetW = Math.max(1, Math.round(w * scale));
          const targetH = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d');
          if (!ctx) return null;
          // Fill white behind transparent PNG screenshots so dark timetable text stays legible in JPEG
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, targetW, targetH);
          ctx.drawImage(img, 0, 0, targetW, targetH);
          const compressedUrl = canvas.toDataURL('image/jpeg', q);
          if (!compressedUrl || !compressedUrl.includes(',')) return null;
          const compressedBase64 = compressedUrl.split(',')[1];
          const compressedBytes = Math.floor((compressedBase64.length * 3) / 4);
          return {
            base64: compressedBase64,
            mimeType: 'image/jpeg',
            dataUrl: compressedUrl,
            fileSize: compressedBytes
          };
        };

        let result = renderToJpeg(maxDimension, quality);
        if (result && result.fileSize > MAX_OCR_FILE_BYTES) {
          const smaller = renderToJpeg(Math.min(maxDimension, 1280), 0.72);
          if (smaller && smaller.fileSize < result.fileSize) {
            result = smaller;
          }
        }
        resolve(result);
      } catch (_e) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

async function readBlobAsBase64(file) {
  if (!file) {
    return { base64: '', mimeType: 'image/jpeg', dataUrl: '', isPdf: false, fileSize: 0 };
  }

  const initialMime = resolveSupportedOcrMimeType(file.type, file.name);
  if (!initialMime) {
    throw new Error(UNSUPPORTED_OCR_FILE_ERROR);
  }
  const pdfSelected = initialMime === 'application/pdf';
  const rawSize = typeof file.size === 'number' ? file.size : 0;
  if (pdfSelected && rawSize > MAX_OCR_FILE_BYTES) {
    throw new Error(PDF_TOO_LARGE_ERROR);
  }

  // PDFs bypass any <canvas> raster compression and are read directly as a data URL
  if (typeof FileReader !== 'undefined') {
    const rawRead = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        const headerMime = dataUrl.match(/^data:([^;]+);base64,/i)?.[1] || '';
        const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : '';
        const mimeType = resolveSupportedOcrMimeType(file.type || headerMime, file.name);
        if (!mimeType) {
          reject(new Error(UNSUPPORTED_OCR_FILE_ERROR));
          return;
        }
        const isPdf = mimeType === 'application/pdf';
        const decodedBytes = rawSize || Math.floor((base64.length * 3) / 4);
        resolve({ base64, mimeType, dataUrl, isPdf, fileSize: decodedBytes });
      };
      reader.onerror = () =>
        reject(new Error(pdfSelected ? 'Could not read selected PDF file' : 'Could not read selected image file'));
      reader.readAsDataURL(file);
    });

    if (rawRead.isPdf) {
      if (rawRead.fileSize > MAX_OCR_FILE_BYTES) {
        throw new Error(PDF_TOO_LARGE_ERROR);
      }
      return rawRead;
    }

    // Downscale/compress large raster screenshots before upload to cut OCR latency and stay under 3 MB
    if (
      rawRead.dataUrl &&
      (rawRead.fileSize > RASTER_COMPRESS_THRESHOLD_BYTES || rawRead.fileSize > MAX_OCR_FILE_BYTES)
    ) {
      const compressed = await compressRasterDataUrlInBrowser(rawRead.dataUrl, rawRead.mimeType);
      if (compressed && compressed.fileSize > 0 && compressed.fileSize < rawRead.fileSize) {
        if (compressed.fileSize > MAX_OCR_FILE_BYTES) {
          throw new Error(IMAGE_TOO_LARGE_ERROR);
        }
        return { ...compressed, isPdf: false };
      }
    }

    if (rawRead.fileSize > MAX_OCR_FILE_BYTES) {
      throw new Error(IMAGE_TOO_LARGE_ERROR);
    }
    return rawRead;
  }

  // Fallback for Node/Vitest environments where FileReader is unavailable
  const mimeType = initialMime;
  const isPdf = mimeType === 'application/pdf';
  let base64 = '';
  let byteLength = rawSize;
  if (typeof file.arrayBuffer === 'function') {
    const ab = await file.arrayBuffer();
    byteLength = ab.byteLength;
    if (byteLength > MAX_OCR_FILE_BYTES) {
      throw new Error(isPdf ? PDF_TOO_LARGE_ERROR : IMAGE_TOO_LARGE_ERROR);
    }
    if (typeof Buffer !== 'undefined') {
      base64 = Buffer.from(ab).toString('base64');
    } else if (typeof btoa === 'function') {
      let binary = '';
      const bytes = new Uint8Array(ab);
      for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
      }
      base64 = btoa(binary);
    }
  }
  const dataUrl = base64 ? `data:${mimeType};base64,${base64}` : '';
  return { base64, mimeType, dataUrl, isPdf, fileSize: byteLength };
}

export async function pickTimetablePhoto(source = 'PROMPT', options = {}) {
  // Support explicit test options or simulated file
  if (options?.testFile) {
    const file = options.testFile;
    let objectUrl = '';
    try {
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        objectUrl = URL.createObjectURL(file);
      }
    } catch (_e) {
      objectUrl = `blob://mock-${file.name || 'timetable.png'}`;
    }
    try {
      const { base64, mimeType, dataUrl, isPdf, fileSize } = await readBlobAsBase64(file);
      const previewUrl = objectUrl || dataUrl || `file://${file.name || (isPdf ? 'timetable.pdf' : 'timetable.png')}`;
      return {
        ok: true,
        cancelled: false,
        file,
        filename: file.name || (isPdf ? 'timetable.pdf' : 'timetable.png'),
        base64,
        mimeType,
        isPdf,
        fileSize,
        previewUrl,
        uri: previewUrl,
        objectUrl
      };
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        error: err?.message || 'Could not read selected timetable file'
      };
    }
  }

  try {
    const camera = getCapPlugin('Camera');
    if (camera && isNativeApp()) {
      const photo = await camera.getPhoto({
        quality: 85,
        allowEditing: false,
        resultType: 'base64',
        source: source === 'CAMERA' ? 'CAMERA' : source === 'PHOTOS' ? 'PHOTOS' : 'PROMPT'
      });
      const format = String(photo?.format || 'jpeg').toLowerCase();
      const mimeType = resolveSupportedOcrMimeType(`image/${format}`, `timetable.${format}`) || 'image/jpeg';
      const base64 = String(photo?.base64String || '').replace(/^data:[^;]+;base64,/i, '');
      const previewUrl = base64 ? `data:${mimeType};base64,${base64}` : (photo?.webPath || '');
      return {
        ok: true,
        cancelled: false,
        base64,
        mimeType,
        isPdf: false,
        fileSize: Math.floor((base64.length * 3) / 4),
        previewUrl,
        uri: previewUrl || photo?.webPath || `native://timetable.${format}`,
        filename: `timetable.${format === 'jpeg' ? 'jpg' : format}`,
        file: null,
        objectUrl: null
      };
    }
  } catch (err) {
    if (isUserCancellation(err)) {
      return { ok: false, cancelled: true };
    }
  }

  // Browser file picker fallback (supports images + PDF schedules)
  if (typeof document !== 'undefined') {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*,application/pdf,.pdf';
      input.style.display = 'none';
      document.body.appendChild(input);

      let resolved = false;
      let changeStarted = false;
      let focusTimer = null;
      const cleanup = () => {
        if (focusTimer) {
          clearTimeout(focusTimer);
          focusTimer = null;
        }
        if (input.parentNode) {
          input.parentNode.removeChild(input);
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', onFocusCheck);
        }
      };

      const finish = (result) => {
        if (resolved) return;
        resolved = true;
        cleanup();
        resolve(result);
      };

      input.addEventListener('change', async () => {
        changeStarted = true;
        if (focusTimer) {
          clearTimeout(focusTimer);
          focusTimer = null;
        }
        const file = input.files && input.files[0];
        if (!file) {
          finish({ ok: false, cancelled: true });
          return;
        }
        const objectUrl =
          typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : '';
        try {
          const { base64, mimeType, dataUrl, isPdf, fileSize } = await readBlobAsBase64(file);
          const previewUrl = objectUrl || dataUrl || `file://${file.name}`;
          finish({
            ok: true,
            cancelled: false,
            file,
            filename: file.name,
            base64,
            mimeType,
            isPdf,
            fileSize,
            previewUrl,
            uri: previewUrl,
            objectUrl
          });
        } catch (err) {
          finish({
            ok: false,
            cancelled: false,
            error: err?.message || 'Could not read selected timetable file'
          });
        }
      });

      input.addEventListener('cancel', () => {
        finish({ ok: false, cancelled: true });
      });

      const onFocusCheck = () => {
        if (focusTimer) clearTimeout(focusTimer);
        focusTimer = setTimeout(() => {
          focusTimer = null;
          if (!resolved && !changeStarted && (!input.files || input.files.length === 0)) {
            finish({ ok: false, cancelled: true });
          }
        }, PICKER_FOCUS_CANCEL_DELAY_MS);
      };

      if (typeof window !== 'undefined') {
        window.addEventListener('focus', onFocusCheck, { once: true });
      }

      input.click();
    });
  }

  return { ok: false, cancelled: true };
}

/* --------------------------------------------------------------------------
   StatusBar, Keyboard, SplashScreen, App initialization
   -------------------------------------------------------------------------- */
export async function initNativeShell(onBackButton) {
  try {
    const statusBar = getCapPlugin('StatusBar');
    if (statusBar && isNativeApp()) {
      // Section 5: Show real iOS status bar with dark text on light
      await statusBar.setStyle({ style: 'LIGHT' });
    }
  } catch (_e) {}

  try {
    const keyboard = getCapPlugin('Keyboard');
    if (keyboard && isNativeApp() && typeof keyboard.addListener === 'function') {
      keyboard.addListener('keyboardWillShow', (info) => {
        if (typeof document !== 'undefined') {
          document.documentElement.style.setProperty('--keyboard-offset', `${info?.keyboardHeight || 0}px`);
          document.body.classList.add('keyboard-open');
        }
      });
      keyboard.addListener('keyboardWillHide', () => {
        if (typeof document !== 'undefined') {
          document.documentElement.style.setProperty('--keyboard-offset', '0px');
          document.body.classList.remove('keyboard-open');
        }
      });
    }
  } catch (_e) {}

  try {
    const appPlugin = getCapPlugin('App');
    if (appPlugin && isNativeApp() && typeof appPlugin.addListener === 'function' && onBackButton) {
      appPlugin.addListener('backButton', () => {
        onBackButton();
      });
    }
  } catch (_e) {}

  try {
    const splash = getCapPlugin('SplashScreen');
    if (splash && isNativeApp()) {
      await splash.hide();
    }
  } catch (_e) {}
}
