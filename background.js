// background.js (Manifest V3 Service Worker - ES Module)

import {
  cloneDefaultSettings,
  MAX_REMOTE_IMAGE_BYTES,
  FETCH_TIMEOUT_MS,
  SESSION_PENDING_IMAGE_KEY,
  extractImageNameFromUrl,
  validateImageSourceUrl
} from './shared/defaults.js';

const CONTEXT_MENU_ID = 'format-product-image';

function createRequestId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// 1. Al instalar o actualizar la extensión
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_ID,
        title: 'Formatear Imagen de Producto...',
        contexts: ['image']
      },
      () => {
        if (chrome.runtime.lastError) {
          console.warn('Aviso al crear menú contextual:', chrome.runtime.lastError.message);
        }
      }
    );
  });

  chrome.storage.local.get('settings', (data) => {
    if (chrome.runtime.lastError) {
      console.error('Error leyendo storage al instalar:', chrome.runtime.lastError.message);
      return;
    }
    if (!data.settings) {
      chrome.storage.local.set({ settings: cloneDefaultSettings() });
    }
  });
});

// 2. Al hacer clic en el ítem del menú contextual
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;

  // Abrir el panel lateral de forma síncrona dentro del gesto de usuario
  if (tab && typeof tab.id === 'number' && tab.id >= 0) {
    chrome.sidePanel.open({ tabId: tab.id }).catch((err) => {
      console.error('No se pudo abrir el panel lateral por tabId:', err);
    });
  } else if (tab && typeof tab.windowId === 'number') {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch((err) => {
      console.error('No se pudo abrir el panel lateral por windowId:', err);
    });
  }

  prepareImageForPanel(info.srcUrl, tab?.id ?? null);
});

// 3. Al hacer clic en el icono de la extensión
chrome.action.onClicked.addListener((tab) => {
  if (tab && typeof tab.id === 'number' && tab.id >= 0) {
    chrome.sidePanel.open({ tabId: tab.id }).catch((err) => {
      console.error('No se pudo abrir el panel lateral:', err);
    });
  }
});

// 4. Mensajería desde el panel lateral (respaldo para imágenes grandes)
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'RETRY_FETCH_IMAGE' && message.payload?.srcUrl) {
    fetchValidatedImage(message.payload.srcUrl)
      .then((result) => sendResponse(result))
      .catch(() =>
        sendResponse({
          error: true,
          message: 'No se pudo cargar la imagen. Puede estar protegida o inaccesible.'
        })
      );
    return true;
  }

  return false;
});

/**
 * Descarga una URL intentando primero con credenciales (para intranets/portales con sesión)
 * y haciendo fallback sin credenciales si el servidor rechaza la petición.
 */
async function fetchWithFallback(url, signal) {
  try {
    const res = await fetch(url, { signal, credentials: 'include' });
    if (res.ok) return res;
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
  }
  return fetch(url, { signal, credentials: 'omit' });
}

/**
 * Valida y descarga una imagen remota con timeout, comprobación MIME y límite de tamaño.
 */
async function fetchValidatedImage(srcUrl) {
  const validation = validateImageSourceUrl(srcUrl);
  if (!validation.ok) {
    return { error: true, message: validation.message };
  }

  const imageName = extractImageNameFromUrl(srcUrl);

  if (validation.kind === 'data') {
    return { error: false, src: srcUrl.trim(), name: imageName };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetchWithFallback(srcUrl.trim(), controller.signal);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (
      contentType &&
      !contentType.startsWith('image/') &&
      !contentType.includes('octet-stream')
    ) {
      return {
        error: true,
        message: 'La URL seleccionada no devolvió una imagen válida.'
      };
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredBytes = parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_REMOTE_IMAGE_BYTES) {
        return {
          error: true,
          message: 'La imagen supera el tamaño máximo permitido (15 MB).'
        };
      }
    }

    const blob = await response.blob();
    if (!blob || blob.size === 0) {
      return { error: true, message: 'La imagen descargada está vacía.' };
    }
    if (blob.size > MAX_REMOTE_IMAGE_BYTES) {
      return {
        error: true,
        message: 'La imagen supera el tamaño máximo permitido (15 MB).'
      };
    }
    if (blob.type && !blob.type.startsWith('image/') && !blob.type.includes('octet-stream')) {
      return {
        error: true,
        message: 'El contenido descargado no corresponde a un formato de imagen.'
      };
    }

    const imageDataUrl = await blobToDataURL(blob);
    return { error: false, src: imageDataUrl, name: imageName };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return {
        error: true,
        message: 'Tiempo de espera agotado al descargar la imagen.'
      };
    }
    console.error('Error fetching image:', err);
    return {
      error: true,
      message: 'No se pudo cargar la imagen. Puede estar protegida o requerir sesión.'
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Notifica al panel (si ya está abierto) que se ha iniciado la carga y luego entrega la imagen.
 */
async function prepareImageForPanel(srcUrl, tabId) {
  const requestId = createRequestId();

  // Avisar inmediatamente al panel si ya está abierto para mostrar indicador de carga
  chrome.runtime
    .sendMessage({
      type: 'LOADING_IMAGE',
      payload: { requestId, tabId }
    })
    .catch(() => {});

  const result = await fetchValidatedImage(srcUrl);

  const payload = result.error
    ? { requestId, tabId, error: true, message: result.message, timestamp: Date.now() }
    : { requestId, tabId, error: false, src: result.src, name: result.name, timestamp: Date.now() };

  // 1. Intentar entrega directa al panel ya abierto
  try {
    const ack = await chrome.runtime.sendMessage({
      type: payload.error ? 'LOAD_ERROR' : 'LOAD_IMAGE',
      payload
    });
    if (ack && ack.received) {
      chrome.storage.session.remove(SESSION_PENDING_IMAGE_KEY).catch(() => {});
      return;
    }
  } catch {
    // El panel todavía se está abriendo; guardamos en storage.session
  }

  // 2. Respaldo persistente en chrome.storage.session
  try {
    await chrome.storage.session.set({ [SESSION_PENDING_IMAGE_KEY]: payload });
  } catch (storageErr) {
    console.warn('Imagen demasiado grande para storage.session, usando referencia ligera:', storageErr);
    if (!payload.error) {
      await chrome.storage.session
        .set({
          [SESSION_PENDING_IMAGE_KEY]: {
            requestId,
            tabId,
            error: false,
            retrySrcUrl: srcUrl,
            name: payload.name,
            timestamp: Date.now()
          }
        })
        .catch((e) => console.error('Error guardando referencia en storage.session:', e));
    }
  }
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('No se pudo leer el contenido de la imagen.'));
    reader.readAsDataURL(blob);
  });
}
