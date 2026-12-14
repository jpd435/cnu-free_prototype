/* ==========================================================================
   CNU FREE V2 — GOOGLE IDENTITY SERVICES HELPER (src/auth-google.js)
   - Lazily loads https://accounts.google.com/gsi/client only when
     import.meta.env.VITE_GOOGLE_CLIENT_ID is configured.
   - Never hardcodes a client ID.
   - Resolves { ok: true, available: true, idToken } or returns
     { ok: false, available: false, reason } cleanly when unconfigured/offline.
   ========================================================================== */

export const GOOGLE_GSI_SRC = 'https://accounts.google.com/gsi/client';

let _scriptLoadPromise = null;
let _runtimeClientId = null;
let _runtimeConfigPromise = null;

export function getGoogleClientId(overrideClientId = undefined) {
  if (overrideClientId !== undefined) {
    return String(overrideClientId || '').trim();
  }
  try {
    const envVal =
      typeof import.meta !== 'undefined' && import.meta.env
        ? import.meta.env.VITE_GOOGLE_CLIENT_ID
        : '';
    const trimmed = String(envVal || '').trim();
    if (trimmed) return trimmed;
  } catch (_e) {
    // fall through to runtime cache
  }
  return _runtimeClientId || '';
}

export async function resolveGoogleClientId(overrideClientId = undefined) {
  if (overrideClientId !== undefined) {
    return String(overrideClientId || '').trim();
  }
  const existing = getGoogleClientId();
  if (existing) {
    return existing;
  }
  if (typeof fetch !== 'function') {
    return '';
  }
  if (_runtimeConfigPromise) {
    return _runtimeConfigPromise;
  }
  _runtimeConfigPromise = (async () => {
    try {
      const res = await fetch('/api/auth/google-config', {
        method: 'GET',
        credentials: 'same-origin'
      });
      if (!res.ok) return '';
      const data = await res.json();
      const cid = typeof data?.clientId === 'string' ? data.clientId.trim() : '';
      if (cid) {
        _runtimeClientId = cid;
      }
      return cid;
    } catch (_e) {
      return '';
    } finally {
      _runtimeConfigPromise = null;
    }
  })();
  return _runtimeConfigPromise;
}

export function isGoogleSignInConfigured(overrideClientId = undefined) {
  return Boolean(getGoogleClientId(overrideClientId));
}

export function resetGoogleScriptLoaderForTest() {
  _scriptLoadPromise = null;
  _runtimeClientId = null;
  _runtimeConfigPromise = null;
}

export function loadGoogleIdentityScript() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Google Sign-In requires a browser environment.'));
  }

  if (window.google?.accounts?.id) {
    return Promise.resolve(window.google.accounts.id);
  }

  if (_scriptLoadPromise) {
    return _scriptLoadPromise;
  }

  _scriptLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GOOGLE_GSI_SRC}"]`);
    if (existing) {
      existing.addEventListener(
        'load',
        () => {
          if (window.google?.accounts?.id) {
            resolve(window.google.accounts.id);
          } else {
            _scriptLoadPromise = null;
            reject(new Error('Google Identity Services loaded without accounts API.'));
          }
        },
        { once: true }
      );
      existing.addEventListener(
        'error',
        () => {
          _scriptLoadPromise = null;
          reject(new Error('Failed to load Google Identity Services script.'));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement('script');
    script.src = GOOGLE_GSI_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (window.google?.accounts?.id) {
        resolve(window.google.accounts.id);
      } else {
        _scriptLoadPromise = null;
        reject(new Error('Google Identity Services unavailable after script load.'));
      }
    };
    script.onerror = () => {
      _scriptLoadPromise = null;
      if (script.parentNode) {
        script.parentNode.removeChild(script);
      }
      reject(new Error('Failed to load Google Identity Services script.'));
    };
    document.head.appendChild(script);
  });

  return _scriptLoadPromise;
}

export async function signInWithGoogle({ clientId = undefined, timeoutMs = 60000 } = {}) {
  const resolvedClientId = await resolveGoogleClientId(clientId);
  if (!resolvedClientId) {
    return {
      ok: false,
      available: false,
      idToken: null,
      reason: 'Google Sign-In is not configured (missing VITE_GOOGLE_CLIENT_ID / GOOGLE_CLIENT_ID).'
    };
  }

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      ok: false,
      available: false,
      idToken: null,
      reason: 'Google Sign-In is unavailable outside a browser.'
    };
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      ok: false,
      available: false,
      idToken: null,
      reason: 'You appear to be offline. Connect to the internet to continue with Google.'
    };
  }

  let gsi;
  try {
    gsi = await loadGoogleIdentityScript();
  } catch (_err) {
    return {
      ok: false,
      available: false,
      idToken: null,
      reason: 'Could not load Google Sign-In. Check your internet connection and try again.'
    };
  }

  if (!gsi || typeof gsi.initialize !== 'function' || typeof gsi.prompt !== 'function') {
    return {
      ok: false,
      available: false,
      idToken: null,
      reason: 'Google Identity Services is unavailable in this browser.'
    };
  }

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        available: true,
        idToken: null,
        cancelled: true,
        reason: 'Google Sign-In timed out. Please try again.'
      });
    }, timeoutMs);

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    try {
      gsi.initialize({
        client_id: resolvedClientId,
        ux_mode: 'popup',
        cancel_on_tap_outside: true,
        error_callback: (err) => {
          const type = String(err?.type || '');
          if (type === 'popup_closed') {
            finish({
              ok: false,
              available: true,
              idToken: null,
              cancelled: true,
              reason: 'Google Sign-In was cancelled.'
            });
          } else if (type === 'popup_failed_to_open') {
            finish({
              ok: false,
              available: true,
              idToken: null,
              cancelled: false,
              reason: 'Google Sign-In popup was blocked by your browser. Allow popups and try again.'
            });
          } else {
            finish({
              ok: false,
              available: true,
              idToken: null,
              cancelled: false,
              reason: 'Google Sign-In failed. Please try again.'
            });
          }
        },
        callback: (response) => {
          const token = typeof response?.credential === 'string' ? response.credential.trim() : '';
          if (token) {
            finish({ ok: true, available: true, idToken: token, reason: null });
          } else {
            finish({
              ok: false,
              available: true,
              idToken: null,
              reason: 'Google did not return a sign-in credential.'
            });
          }
        }
      });

      gsi.prompt((notification) => {
        if (!notification || settled) return;
        const notDisplayed =
          typeof notification.isNotDisplayed === 'function' && notification.isNotDisplayed();
        const skipped =
          typeof notification.isSkippedMoment === 'function' && notification.isSkippedMoment();
        const dismissed =
          typeof notification.isDismissedMoment === 'function' && notification.isDismissedMoment();

        if (dismissed) {
          const dismissReason =
            typeof notification.getDismissedReason === 'function'
              ? notification.getDismissedReason()
              : '';
          if (dismissReason === 'credential_returned') {
            return;
          }
          finish({
            ok: false,
            available: true,
            idToken: null,
            cancelled: true,
            reason: 'Google Sign-In was cancelled.'
          });
          return;
        }

        if (notDisplayed || skipped) {
          const detail =
            (typeof notification.getNotDisplayedReason === 'function' &&
              notification.getNotDisplayedReason()) ||
            (typeof notification.getSkippedReason === 'function' &&
              notification.getSkippedReason()) ||
            '';
          const friendly = {
            unregistered_origin:
              'Google Sign-In is not enabled for this website address yet. Please try email sign-in.',
            invalid_client: 'Google Sign-In is not configured correctly. Please try email sign-in.',
            missing_client_id: 'Google Sign-In is not configured. Please try email sign-in.',
            suppressed_by_user:
              'Google Sign-In was dismissed earlier. Clear the site setting for Google prompts or try again later.',
            opt_out_or_no_session: 'No Google session found. Sign in to Google in your browser and try again.'
          }[String(detail)];
          finish({
            ok: false,
            available: true,
            idToken: null,
            cancelled: false,
            reason: friendly
              ? friendly
              : detail
              ? `Google Sign-In prompt could not be shown (${detail}).`
              : 'Google Sign-In prompt was blocked or dismissed. Allow sign-in popups and try again.'
          });
        }
      });
    } catch (err) {
      finish({
        ok: false,
        available: false,
        idToken: null,
        reason: err?.message || 'Google Sign-In could not be started.'
      });
    }
  });
}
