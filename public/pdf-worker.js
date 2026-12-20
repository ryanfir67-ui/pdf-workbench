// ============================================================
// public/pdf-worker.js — Browser Web Worker (Full-Fix Single File)
// Memuat pdf.js + pdf.worker + pdf-lib secara lokal dari /vendor/
// ============================================================

importScripts(
  './vendor/pdf.min.js',
  './vendor/pdf.worker.min.js',
  './vendor/pdf-lib.min.js'
);

// Daftarkan handler worker langsung ke globalThis.pdfjsWorker
// agar PDF.js tidak perlu memuat fake worker via DOM/document.
if (!self.pdfjsWorker) {
  if (self['pdfjs-dist/build/pdf.worker']) {
    self.pdfjsWorker = self['pdfjs-dist/build/pdf.worker'];
  } else if (self.pdfjsWorker) {
    // sudah terpasang oleh bundle
  }
}

// Matikan nested Worker karena kita sudah berada di dalam Web Worker
try {
  self.Worker = undefined;
} catch (_) {}

// Arahkan workerSrc ke file lokal (hanya sebagai referensi)
if (typeof pdfjsLib !== 'undefined' && pdfjsLib.GlobalWorkerOptions) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
}

const MAX_UNDO = 15;

let workingBytes = null;
let pdfjsDoc = null;
let pdfLibDoc = null;
let pageCount = 0;
let pageOps = new Map();
let undoStack = [];
let redoStack = [];

function post(type, payload = {}, transfer = []) {
  self.postMessage({ type, ...payload }, transfer);
}

function ensureOps(pageIndex) {
  if (!pageOps.has(pageIndex)) {
    pageOps.set(pageIndex, { texts: [], images: [], redactions: [] });
  }
  return pageOps.get(pageIndex);
}

function getPageOps(pageIndex) {
  const ops = pageOps.get(pageIndex) || { texts: [], images: [], redactions: [] };
  return { texts: ops.texts, images: ops.images, redactions: ops.redactions };
}

function serializeOpsMap() {
  const arr = [];
  for (const [k, v] of pageOps.entries()) {
    arr.push([k, JSON.parse(JSON.stringify(v))]);
  }
  return arr;
}

function restoreOpsMap(arr) {
  pageOps = new Map();
  for (const [k, v] of arr || []) {
    pageOps.set(k, {
      texts: v.texts || [],
      images: v.images || [],
      redactions: v.redactions || [],
    });
  }
}

function postHistory() {
  post('history-updated', {
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
  });
}

function pushUndo() {
  if (!workingBytes) return;
  undoStack.push({
    bytes: workingBytes.slice(),
    ops: serializeOpsMap(),
  });
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack = [];
  postHistory();
}

async function reloadFromWorking() {
  if (!workingBytes) throw new Error('workingBytes kosong');

  const loadingTask = pdfjsLib.getDocument({
    data: workingBytes.slice(),
    useWorkerFetch: false,
    isEvalSupported: false,
  });

  pdfjsDoc = await loadingTask.promise;
  pdfLibDoc = await PDFLib.PDFDocument.load(workingBytes.slice());
  pageCount = pdfLibDoc.getPageCount();
}

async function saveAndReload() {
  const saved = await pdfLibDoc.save();
  workingBytes = new Uint8Array(saved).slice();
  await reloadFromWorking();
}

async function loadPdf(buffer) {
  workingBytes = new Uint8Array(buffer).slice();
  pageOps = new Map();
  undoStack = [];
  redoStack = [];
  await reloadFromWorking();
  post('loaded', { pageCount });
  postHistory();
}

async function renderPage(pageIndex, scale = 1.5) {
  if (!pdfjsDoc || pageIndex < 0 || pageIndex >= pageCount) return;

  const page = await pdfjsDoc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale });

  const canvas = new OffscreenCanvas(
    Math.max(1, Math.floor(viewport.width)),
    Math.max(1, Math.floor(viewport.height))
  );
  const ctx = canvas.getContext('2d');

  await page.render({
    canvasContext: ctx,
    viewport,
  }).promise;

  const textContent = await page.getTextContent();
  const textItems = (textContent.items || [])
    .filter(item => item.str && item.str.trim())
    .map(item => {
      const [a, b, c, d, e, f] = item.transform;
      const fs = Math.hypot(a, b) || item.height || 12;
      const th = Math.hypot(c, d) || fs;
      const ux = [a / fs, b / fs];
      const uy = [-b / fs, a / fs];
      const tw = item.width > 0 ? item.width : fs * (item.str.length || 1) * 0.5;

      const p0 = { x: e, y: f };
      const p1 = { x: e + ux[0] * tw, y: f + ux[1] * tw };
      const p2 = { x: e + ux[0] * tw + uy[0] * th, y: f + ux[1] * tw + uy[1] * th };
      const p3 = { x: e + uy[0] * th, y: f + uy[1] * th };

      return {
        str: item.str,
        x: e,
        y: f,
        width: tw,
        height: th,
        fontSize: fs,
        rotationDeg: Math.atan2(b, a) * 180 / Math.PI,
        bbox: {
          minX: Math.min(p0.x, p1.x, p2.x, p3.x),
          minY: Math.min(p0.y, p1.y, p2.y, p3.y),
          maxX: Math.max(p0.x, p1.x, p2.x, p3.x),
          maxY: Math.max(p0.y, p1.y, p2.y, p3.y),
        },
        fontName: item.fontName || '',
      };
    });

  const bitmap = canvas.transferToImageBitmap
    ? canvas.transferToImageBitmap()
    : await createImageBitmap(canvas);

  post('rendered', {
    pageIndex,
    bitmap,
    width: viewport.width,
    height: viewport.height,
    scale,
    textItems,
    pageWidth: page.view[2],
    pageHeight: page.view[3],
    viewportTransform: Array.from(viewport.transform),
    rotation: viewport.rotation || 0,
    ops: getPageOps(pageIndex),
  }, [bitmap]);
}

function emitOps(pageIndex) {
  post('ops-updated', {
    pageIndex,
    ops: getPageOps(pageIndex),
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
  });
}

function addText(pageIndex, overlay) {
  pushUndo();
  ensureOps(pageIndex).texts.push(overlay);
  emitOps(pageIndex);
}

function addRedaction(pageIndex, rect) {
  pushUndo();
  ensureOps(pageIndex).redactions.push(rect);
  emitOps(pageIndex);
}

function addImage(pageIndex, image) {
  pushUndo();
  ensureOps(pageIndex).images.push(image);
  emitOps(pageIndex);
}

function replaceText(pageIndex, rect, overlay) {
  pushUndo();
  const ops = ensureOps(pageIndex);
  ops.redactions.push(rect);
  ops.texts.push(overlay);
  emitOps(pageIndex);
}

function deleteOverlay(pageIndex, kind) {
  if (!['texts', 'images', 'redactions'].includes(kind)) return;
  const ops = ensureOps(pageIndex);
  if (!ops[kind].length) {
    post('info', { message: 'Tidak ada overlay untuk dihapus' });
    return;
  }
  pushUndo();
  ops[kind].pop();
  emitOps(pageIndex);
}

function clearOverlays(pageIndex) {
  const ops = ensureOps(pageIndex);
  if (!ops.texts.length && !ops.images.length && !ops.redactions.length) {
    post('info', { message: 'Halaman ini tidak punya overlay' });
    return;
  }
  pushUndo();
  pageOps.set(pageIndex, { texts: [], images: [], redactions: [] });
  emitOps(pageIndex);
}

async function rotatePage(pageIndex, delta) {
  if (!pdfLibDoc || pageIndex < 0 || pageIndex >= pageCount) return;
  pushUndo();
  const page = pdfLibDoc.getPage(pageIndex);
  const cur = page.getRotation().angle || 0;
  page.setRotation(PDFLib.degrees(((cur + delta) % 360 + 360) % 360));
  await saveAndReload();
  post('structure-updated', { pageCount, pageIndex, reason: 'rotate' });
  postHistory();
}

async function deletePage(pageIndex) {
  if (!pdfLibDoc || pageCount <= 1) {
    post('error', { message: 'Minimal harus tersisa satu halaman' });
    return;
  }
  pushUndo();
  pdfLibDoc.removePage(pageIndex);

  const newOps = new Map();
  for (const [k, v] of pageOps.entries()) {
    if (k < pageIndex) newOps.set(k, v);
    else if (k > pageIndex) newOps.set(k - 1, v);
  }
  pageOps = newOps;

  await saveAndReload();
  const nextIndex = Math.min(pageIndex, pageCount - 1);
  post('structure-updated', { pageCount, pageIndex: nextIndex, reason: 'delete' });
  postHistory();
}

async function insertBlankPage(afterIndex) {
  if (!pdfLibDoc) return;
  pushUndo();
  const ref = pdfLibDoc.getPage(afterIndex);
  pdfLibDoc.insertPage(afterIndex + 1, [ref.getWidth(), ref.getHeight()]);

  const newOps = new Map();
  for (const [k, v] of pageOps.entries()) {
    if (k <= afterIndex) newOps.set(k, v);
    else newOps.set(k + 1, v);
  }
  pageOps = newOps;

  await saveAndReload();
  post('structure-updated', { pageCount, pageIndex: afterIndex + 1, reason: 'insert' });
  postHistory();
}

async function removeEmbeddedImages(pageIndex) {
  if (!pdfLibDoc || pageIndex < 0 || pageIndex >= pageCount) return;
  pushUndo();

  let removed = 0;
  try {
    const page = pdfLibDoc.getPage(pageIndex);
    const resources = page.node.Resources();
    if (resources) {
      const xObjects = resources.lookup(PDFLib.PDFName.of('XObject'));
      if (xObjects && typeof xObjects.entries === 'function') {
        const keys = [];
        for (const [key, ref] of xObjects.entries()) {
          const obj = pdfLibDoc.context.lookup(ref);
          const dict = obj?.dict || obj?.dictionary;
          const subtype = dict?.get ? dict.get(PDFLib.PDFName.of('Subtype')) : null;
          if (subtype === PDFLib.PDFName.of('Image')) {
            keys.push(key);
          }
        }
        for (const key of keys) {
          xObjects.delete(key);
          removed++;
        }
      }
    }
  } catch (e) {
    post('error', { message: 'Gagal membaca resource gambar: ' + e.message });
    undoStack.pop();
    postHistory();
    return;
  }

  if (removed === 0) {
    undoStack.pop();
    postHistory();
    post('info', { message: 'Tidak ada gambar XObject di halaman ini' });
    return;
  }

  await saveAndReload();
  post('images-removed', { pageIndex, removed, pageCount });
  postHistory();
}

async function undo() {
  if (!undoStack.length) return;
  redoStack.push({ bytes: workingBytes.slice(), ops: serializeOpsMap() });
  const snap = undoStack.pop();
  workingBytes = snap.bytes.slice();
  restoreOpsMap(snap.ops);
  await reloadFromWorking();
  post('restored', { pageCount });
  postHistory();
}

async function redo() {
  if (!redoStack.length) return;
  undoStack.push({ bytes: workingBytes.slice(), ops: serializeOpsMap() });
  const snap = redoStack.pop();
  workingBytes = snap.bytes.slice();
  restoreOpsMap(snap.ops);
  await reloadFromWorking();
  post('restored', { pageCount });
  postHistory();
}

function dataUrlToUint8(dataUrl) {
  const base64 = dataUrl.split(',')[1];
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hexToRgb(hex) {
  const n = parseInt(String(hex || '#223b54').replace('#', ''), 16);
  return PDFLib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

async function exportPdf(target) {
  if (!workingBytes) {
    post('error', { message: 'Belum ada PDF yang dimuat' });
    return;
  }

  const doc = await PDFLib.PDFDocument.load(workingBytes.slice());
  const fontCache = new Map();

  async function getFont(bold, italic) {
    const key = `${bold ? 'B' : ''}${italic ? 'I' : ''}` || 'R';
    if (fontCache.has(key)) return fontCache.get(key);

    let std = PDFLib.StandardFonts.Helvetica;
    if (bold && italic) std = PDFLib.StandardFonts.HelveticaBoldOblique;
    else if (bold) std = PDFLib.StandardFonts.HelveticaBold;
    else if (italic) std = PDFLib.StandardFonts.HelveticaOblique;

    const f = await doc.embedFont(std);
    fontCache.set(key, f);
    return f;
  }

  for (const [pageIndex, ops] of pageOps.entries()) {
    if (pageIndex >= doc.getPageCount()) continue;
    const page = doc.getPage(pageIndex);

    for (const r of ops.redactions) {
      page.drawRectangle({
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        color: PDFLib.rgb(1, 1, 1),
        opacity: 1,
      });
    }

    for (const img of ops.images) {
      try {
        const bytes = dataUrlToUint8(img.dataUrl);
        const embedded = img.dataUrl.startsWith('data:image/png')
          ? await doc.embedPng(bytes)
          : await doc.embedJpg(bytes);

        const theta = (img.rotationDeg || 0) * Math.PI / 180;
        const cos = Math.cos(theta);
        const sin = Math.sin(theta);
        const w = img.width;
        const h = img.height;

        const dx = (w / 2) * cos - (h / 2) * sin;
        const dy = (w / 2) * sin + (h / 2) * cos;

        const drawX = img.centerX - dx;
        const drawY = img.centerY - dy;

        page.drawImage(embedded, {
          x: drawX,
          y: drawY,
          width: w,
          height: h,
          rotate: PDFLib.degrees(img.rotationDeg || 0),
        });
      } catch (e) {
        // Lewati gambar rusak, lanjutkan ekspor
      }
    }

    for (const t of ops.texts) {
      const text = t.text || '';
      if (!text) continue;

      const font = await getFont(!!t.bold, !!t.italic);
      const fs = t.fontSize || 12;
      const lineH = fs * 1.3;
      const theta = (t.rotationDeg || 0) * Math.PI / 180;
      const lines = text.split('\n');

      for (let i = 0; i < lines.length; i++) {
        const px = t.x + i * Math.sin(theta) * lineH;
        const py = t.y - i * Math.cos(theta) * lineH;
        page.drawText(lines[i], {
          x: px,
          y: py,
          size: fs,
          font,
          color: hexToRgb(t.color || '#223b54'),
          rotate: PDFLib.degrees(t.rotationDeg || 0),
        });
      }
    }
  }

  const saved = await doc.save();
  const bytes = new Uint8Array(saved).slice();
  post('exported', { bytes: bytes.buffer, target: target || 'download' }, [bytes.buffer]);
}

// Router pesan utama worker (ditimpa di sini setelah importScripts selesai)
self.onmessage = async (e) => {
  const { type, ...data } = e.data;
  try {
    switch (type) {
      case 'load':
        await loadPdf(data.buffer);
        break;
      case 'render':
        await renderPage(data.pageIndex, data.scale || 1.5);
        break;
      case 'add-text':
        addText(data.pageIndex, data.overlay);
        break;
      case 'add-redaction':
        addRedaction(data.pageIndex, data.rect);
        break;
      case 'add-image':
        addImage(data.pageIndex, data.image);
        break;
      case 'replace-text':
        replaceText(data.pageIndex, data.rect, data.overlay);
        break;
      case 'delete-overlay':
        deleteOverlay(data.pageIndex, data.kind);
        break;
      case 'clear-overlays':
        clearOverlays(data.pageIndex);
        break;
      case 'rotate':
        await rotatePage(data.pageIndex, data.delta);
        break;
      case 'delete-page':
        await deletePage(data.pageIndex);
        break;
      case 'insert-page':
        await insertBlankPage(data.afterIndex);
        break;
      case 'remove-embedded-images':
        await removeEmbeddedImages(data.pageIndex);
        break;
      case 'undo':
        await undo();
        break;
      case 'redo':
        await redo();
        break;
      case 'export':
        await exportPdf(data.target);
        break;
      default:
        post('error', { message: `Perintah tidak dikenal: ${type}` });
    }
  } catch (err) {
    post('error', { message: err.message || String(err), stack: err.stack });
  }
};
