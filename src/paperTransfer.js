/**
 * Lossless 3480×3480 Paper & Layer Transfer Store (IndexedDB)
 * Enables seamless transfer of the active painting sheet, raised bump heightmap,
 * paper colour, and paint palette between Pendulum Lab (index.html) and Drop Studio (drop.html)
 * so artists can build up unlimited combined layers across both generative modes.
 */

const DB_NAME = 'ragdoll-generative-studio-v1';
const STORE_NAME = 'paperTransfer';
const RECORD_KEY = 'pending';

function openTransferDB(timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('IndexedDB open timed out'));
      }
    }, timeoutMs);

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    let req;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch (err) {
      finish(reject, err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onblocked = () => finish(reject, new Error('IndexedDB open blocked by another tab'));
    req.onsuccess = () => finish(resolve, req.result);
    req.onerror = () => finish(reject, req.error || new Error('IndexedDB open failed'));
  });
}

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode canvas to PNG blob'));
    }, 'image/png');
  });
}

/**
 * Instant, bit-for-bit lossless raw pixel snapshot (~30ms for 3480x3480 vs 5-15s for PNG compression!).
 * Stored directly as an ArrayBuffer in IndexedDB for near-instant same-origin mode transfers.
 */
export function canvasToTransferData(canvas) {
  const width = canvas.width;
  const height = canvas.height;
  const ctx = canvas.getContext('2d');
  const imgData = ctx.getImageData(0, 0, width, height);
  return {
    __rawTransfer: true,
    width,
    height,
    buffer: imgData.data.buffer,
  };
}

export async function blobToDrawable(blob) {
  if (!blob) return null;
  if (blob.__rawTransfer && blob.buffer && blob.width && blob.height) {
    const imgData = new ImageData(new Uint8ClampedArray(blob.buffer), blob.width, blob.height);
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(imgData);
    }
    const c = document.createElement('canvas');
    c.width = blob.width;
    c.height = blob.height;
    c.getContext('2d').putImageData(imgData, 0, 0);
    return c;
  }
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob);
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

/**
 * Saves a lossless paper snapshot (or initial mode setup config) into IndexedDB
 * before navigating to the target generative mode.
 */
export async function savePaperTransfer({
  colorBlob = null,
  bumpBlob = null,
  paperHex = '#faf6ee',
  palette = [],
  fromMode = 'pendulum',
  layerCount = 1,
  hasPaint = false,
  autoStart = true,
} = {}) {
  const db = await openTransferDB();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { db.close(); } catch (_) {}
        reject(new Error('IndexedDB write timed out'));
      }
    }, 10000);

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { db.close(); } catch (_) {}
      fn(val);
    };

    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(
      {
        colorBlob,
        bumpBlob,
        paperHex,
        palette: Array.isArray(palette) ? [...palette] : [],
        fromMode,
        layerCount: Math.max(1, layerCount | 0),
        hasPaint: !!hasPaint,
        autoStart: !!autoStart,
        timestamp: Date.now(),
      },
      RECORD_KEY
    );
    tx.oncomplete = () => finish(resolve, true);
    tx.onerror = () => finish(reject, tx.error || new Error('Failed to save paper transfer'));
    tx.onabort = () => finish(reject, tx.error || new Error('Paper transfer write aborted'));
  });
}

/**
 * Reads and consumes any pending paper transfer from IndexedDB.
 * Returns null if no transfer is waiting.
 */
export async function consumePaperTransfer() {
  const db = await openTransferDB();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { db.close(); } catch (_) {}
        reject(new Error('IndexedDB read timed out'));
      }
    }, 10000);

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { db.close(); } catch (_) {}
      fn(val);
    };

    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const getReq = store.get(RECORD_KEY);
    let record = null;
    getReq.onsuccess = () => {
      record = getReq.result || null;
      if (record) {
        store.delete(RECORD_KEY);
      }
    };
    tx.oncomplete = () => finish(resolve, record);
    tx.onerror = () => finish(reject, tx.error || new Error('Failed to load paper transfer'));
    tx.onabort = () => finish(reject, tx.error || new Error('Paper transfer read aborted'));
  });
}

const AUTOSAVE_KEY = 'autosave';

/**
 * Persists a lossless canvas snapshot in IndexedDB so returning users can resume
 * their exact artwork after closing the tab or browser.
 */
export async function saveCanvasAutosave({
  colorBlob = null,
  bumpBlob = null,
  paperHex = '#faf6ee',
  palette = [],
  mode = 'pendulum',
  layerCount = 1,
} = {}) {
  if (!colorBlob) return false;
  const db = await openTransferDB();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { db.close(); } catch (_) {}
        reject(new Error('Autosave write timed out'));
      }
    }, 10000);
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { db.close(); } catch (_) {}
      fn(val);
    };
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(
      {
        colorBlob,
        bumpBlob,
        paperHex,
        palette: Array.isArray(palette) ? [...palette] : [],
        mode,
        layerCount: Math.max(1, layerCount | 0),
        timestamp: Date.now(),
      },
      AUTOSAVE_KEY
    );
    tx.oncomplete = () => finish(resolve, true);
    tx.onerror = () => finish(reject, tx.error || new Error('Failed to write autosave'));
    tx.onabort = () => finish(reject, tx.error || new Error('Autosave write aborted'));
  });
}

/**
 * Loads the persisted canvas autosave (without deleting it) so the user can resume.
 */
export async function loadCanvasAutosave() {
  const db = await openTransferDB();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { db.close(); } catch (_) {}
        reject(new Error('Autosave read timed out'));
      }
    }, 10000);
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { db.close(); } catch (_) {}
      fn(val);
    };
    const tx = db.transaction(STORE_NAME, 'readonly');
    const getReq = tx.objectStore(STORE_NAME).get(AUTOSAVE_KEY);
    let record = null;
    getReq.onsuccess = () => {
      record = getReq.result || null;
    };
    tx.oncomplete = () => finish(resolve, record);
    tx.onerror = () => finish(reject, tx.error || new Error('Failed to load autosave'));
    tx.onabort = () => finish(reject, tx.error || new Error('Autosave read aborted'));
  });
}

/**
 * Clears the persisted canvas autosave (called on Reset).
 */
export async function clearCanvasAutosave() {
  const db = await openTransferDB();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { db.close(); } catch (_) {}
        reject(new Error('Autosave clear timed out'));
      }
    }, 8000);
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { db.close(); } catch (_) {}
      fn(val);
    };
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(AUTOSAVE_KEY);
    tx.oncomplete = () => finish(resolve, true);
    tx.onerror = () => finish(reject, tx.error || new Error('Failed to clear autosave'));
    tx.onabort = () => finish(reject, tx.error || new Error('Autosave clear aborted'));
  });
}
