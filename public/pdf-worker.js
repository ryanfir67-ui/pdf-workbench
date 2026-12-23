// ============================================================
// public/pdf-worker.js — Foxit-like Browser Web Worker (Full)
// ============================================================

importScripts('./vendor/pdf.min.js', './vendor/pdf.worker.min.js', './vendor/pdf-lib.min.js');

if (!self.pdfjsWorker) {
  if (self['pdfjs-dist/build/pdf.worker']) {
    self.pdfjsWorker = self['pdfjs-dist/build/pdf.worker'];
  }
}
try { self.Worker = undefined; } catch (_) {}
if (typeof pdfjsLib !== 'undefined' && pdfjsLib.GlobalWorkerOptions) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.js';
}

const MAX_UNDO = 8;
let workingBytes = null;
let pdfjsDoc = null;
let pdfLibDoc = null;
let pageCount = 0;
let pageOps = new Map();
let undoStack = [];
let redoStack = [];
let thumbQueue = [];
let thumbBusy = false;

let docOps = defaultDocOps();

function defaultDocOps() {
  return {
    watermark: { enabled: false, text: 'CONTOH WATERMARK', fontSize: 48, color: '#888888', opacity: 0.25, rotationDeg: -45 },
    pageNumbers: { enabled: false, format: 'Halaman {n} dari {total}', fontSize: 10, color: '#333333', position: 'bottom-center', start: 1 },
  };
}

function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}
function post(type, payload = {}, transfer = []) {
  self.postMessage({ type, ...payload }, transfer);
}
function newOps() {
  return { texts: [], images: [], shapes: [], drawings: [], redactions: [], highlights: [], notes: [] };
}
function ensureOps(pageIndex) {
  if (!pageOps.has(pageIndex)) pageOps.set(pageIndex, newOps());
  const o = pageOps.get(pageIndex);
  if (!o.texts) o.texts = [];
  if (!o.images) o.images = [];
  if (!o.shapes) o.shapes = [];
  if (!o.drawings) o.drawings = [];
  if (!o.redactions) o.redactions = [];
  if (!o.highlights) o.highlights = [];
  if (!o.notes) o.notes = [];
  return o;
}
function getOpsRaw(pageIndex) {
  const o = pageOps.get(pageIndex);
  return o ? o : newOps();
}
function cloneOps(o) { return JSON.parse(JSON.stringify(o)); }
function serializeOpsMap() {
  return Array.from(pageOps.entries()).map(([k, v]) => [k, cloneOps(v)]);
}
function restoreOpsMap(arr) {
  pageOps = new Map();
  for (const [k, v] of arr || []) {
    const base = newOps();
    pageOps.set(k, {
      texts: v.texts || [], images: v.images || [], shapes: v.shapes || [],
      drawings: v.drawings || [], redactions: v.redactions || [],
      highlights: v.highlights || [], notes: v.notes || [],
    });
  }
}
function postHistory() {
  post('history-updated', { canUndo: undoStack.length > 0, canRedo: redoStack.length > 0 });
}
function snapshot() {
  return { bytes: workingBytes ? workingBytes.slice() : null, ops: serializeOpsMap(), docOps: JSON.parse(JSON.stringify(docOps)) };
}
function pushUndo() {
  if (!workingBytes) return;
  undoStack.push(snapshot());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack = [];
  postHistory();
}
function getMetadata() {
  const g = (fn) => { try { return fn() || ''; } catch (_) { return ''; } };
  return {
    title: g(() => pdfLibDoc.getTitle()),
    author: g(() => pdfLibDoc.getAuthor()),
    subject: g(() => pdfLibDoc.getSubject()),
    keywords: g(() => pdfLibDoc.getKeywords()),
    creator: g(() => pdfLibDoc.getCreator()),
    producer: g(() => pdfLibDoc.getProducer()),
  };
}

async function reloadFromWorking() {
  if (!workingBytes) throw new Error('workingBytes kosong');
  pdfjsDoc = await pdfjsLib.getDocument({
    data: workingBytes.slice(),
    useWorkerFetch: false,
    isEvalSupported: false,
  }).promise;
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
  docOps = defaultDocOps();
  undoStack = [];
  redoStack = [];
  thumbQueue = [];
  thumbBusy = false;
  await reloadFromWorking();
  post('loaded', { pageCount });
  post('doc-ops-updated', { docOps });
  post('metadata-updated', { metadata: getMetadata() });
  postHistory();
}

async function renderPage(pageIndex, scale = 1.5) {
  if (!pdfjsDoc || pageIndex < 0 || pageIndex >= pageCount) return;
  const page = await pdfjsDoc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale });

  const canvas = new OffscreenCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport }).promise;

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
        str: item.str, x: e, y: f, width: tw, height: th, fontSize: fs,
        rotationDeg: Math.atan2(b, a) * 180 / Math.PI,
        bbox: {
          minX: Math.min(p0.x, p1.x, p2.x, p3.x), minY: Math.min(p0.y, p1.y, p2.y, p3.y),
          maxX: Math.max(p0.x, p1.x, p2.x, p3.x), maxY: Math.max(p0.y, p1.y, p2.y, p3.y),
        },
        fontName: item.fontName || '',
      };
    });

  const bitmap = canvas.transferToImageBitmap ? canvas.transferToImageBitmap() : await createImageBitmap(canvas);

  post('rendered', {
    pageIndex, bitmap, width: viewport.width, height: viewport.height, scale,
    textItems, pageWidth: page.view[2], pageHeight: page.view[3],
    viewportTransform: Array.from(viewport.transform),
    rotation: viewport.rotation || 0,
    ops: cloneOps(getOpsRaw(pageIndex)),
  }, [bitmap]);
}

function enqueueThumb(pageIndex, scale = 0.25) {
  thumbQueue.push({ pageIndex, scale });
  processThumbQueue();
}
async function processThumbQueue() {
  if (thumbBusy) return;
  thumbBusy = true;
  while (thumbQueue.length) {
    const { pageIndex, scale } = thumbQueue.shift();
    try {
      if (!pdfjsDoc || pageIndex < 0 || pageIndex >= pageCount) continue;
      const page = await pdfjsDoc.getPage(pageIndex + 1);
      const vp = page.getViewport({ scale });
      const canvas = new OffscreenCanvas(Math.max(1, Math.floor(vp.width)), Math.max(1, Math.floor(vp.height)));
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const bitmap = canvas.transferToImageBitmap ? canvas.transferToImageBitmap() : await createImageBitmap(canvas);
      post('thumbnail-rendered', { pageIndex, bitmap, width: vp.width, height: vp.height }, [bitmap]);
    } catch (e) {
      post('thumbnail-error', { pageIndex, message: e.message });
    }
  }
  thumbBusy = false;
}

function emitOps(pageIndex) {
  post('ops-updated', {
    pageIndex,
    ops: cloneOps(getOpsRaw(pageIndex)),
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
  });
}

function addText(pageIndex, overlay) {
  pushUndo();
  overlay.id = overlay.id || uid();
  ensureOps(pageIndex).texts.push(overlay);
  emitOps(pageIndex);
}
function replaceText(pageIndex, rect, overlay) {
  pushUndo();
  const ops = ensureOps(pageIndex);
  const idCover = uid();
  ops.redactions.push({
    id: idCover,
    centerX: rect.x + rect.width / 2,
    centerY: rect.y + rect.height / 2,
    width: rect.width,
    height: rect.height,
    rotationDeg: 0,
    fillColor: '#ffffff',
    opacity: 1,
  });
  overlay.id = overlay.id || uid();
  ops.texts.push(overlay);
  emitOps(pageIndex);
}
function addImage(pageIndex, image) {
  pushUndo();
  image.id = image.id || uid();
  ensureOps(pageIndex).images.push(image);
  emitOps(pageIndex);
}
function addShape(pageIndex, shape) {
  pushUndo();
  shape.id = shape.id || uid();
  ensureOps(pageIndex).shapes.push(shape);
  emitOps(pageIndex);
}
function addDrawing(pageIndex, drawing) {
  pushUndo();
  drawing.id = drawing.id || uid();
  ensureOps(pageIndex).drawings.push(drawing);
  emitOps(pageIndex);
}
function addRedaction(pageIndex, data) {
  pushUndo();
  data.id = data.id || uid();
  ensureOps(pageIndex).redactions.push(data);
  emitOps(pageIndex);
}
function addHighlight(pageIndex, data) {
  pushUndo();
  data.id = data.id || uid();
  ensureOps(pageIndex).highlights.push(data);
  emitOps(pageIndex);
}
function wrapNoteLines(text, width, fontSize) {
  const maxChars = Math.max(10, Math.floor(width / (fontSize * 0.55)));
  const words = String(text).split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length <= maxChars) {
      cur = (cur ? cur + ' ' : '') + w;
    } else {
      if (cur) lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  if (!lines.length) lines.push('');
  return lines;
}
function addNote(pageIndex, note) {
  pushUndo();
  const fontSize = 10;
  const width = 140;
  const lines = wrapNoteLines(note.text || '', width - 8, fontSize);
  const height = lines.length * fontSize * 1.35 + 8;
  const obj = {
    id: note.id || uid(),
    x: note.x, yTop: note.yTop,
    width, height, fontSize, lines,
    color: note.color || '#ffe066',
    text: note.text || '',
  };
  ensureOps(pageIndex).notes.push(obj);
  emitOps(pageIndex);
}
function deleteObject(pageIndex, kind, id) {
  const valid = ['texts', 'images', 'shapes', 'drawings', 'redactions', 'highlights', 'notes'];
  if (!valid.includes(kind)) return;
  const ops = ensureOps(pageIndex);
  const arr = ops[kind];
  const idx = arr.findIndex(o => o.id === id);
  if (idx === -1) return;
  pushUndo();
  arr.splice(idx, 1);
  emitOps(pageIndex);
}
function clearOverlays(pageIndex) {
  const ops = ensureOps(pageIndex);
  const total = ops.texts.length + ops.images.length + ops.shapes.length + ops.drawings.length + ops.redactions.length + ops.highlights.length + ops.notes.length;
  if (!total) { post('info', { message: 'Halaman ini tidak punya overlay' }); return; }
  pushUndo();
  pageOps.set(pageIndex, newOps());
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
  if (!pdfLibDoc || pageCount <= 1) { post('error', { message: 'Minimal harus tersisa satu halaman' }); return; }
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
  newOps.set(afterIndex + 1, newOps());
  pageOps = newOps;
  await saveAndReload();
  post('structure-updated', { pageCount, pageIndex: afterIndex + 1, reason: 'insert' });
  postHistory();
}
async function duplicatePage(pageIndex) {
  if (!pdfLibDoc || pageIndex < 0 || pageIndex >= pageCount) return;
  pushUndo();
  const newDoc = await PDFLib.PDFDocument.create();
  const indices = Array.from({ length: pageCount }, (_, i) => i);
  const copied = await newDoc.copyPages(pdfLibDoc, indices);
  copied.forEach(p => newDoc.addPage(p));
  const [dup] = await newDoc.copyPages(pdfLibDoc, [pageIndex]);
  newDoc.insertPage(pageIndex + 1, dup);

  const opsArr = [];
  for (let i = 0; i < pageCount; i++) {
    opsArr.push(cloneOps(getOpsRaw(i)));
    if (i === pageIndex) opsArr.push(cloneOps(getOpsRaw(i)));
  }
  pageOps = new Map(opsArr.map((o, i) => [i, o]));
  workingBytes = new Uint8Array(await newDoc.save()).slice();
  await reloadFromWorking();
  post('structure-updated', { pageCount, pageIndex: pageIndex + 1, reason: 'duplicate' });
  postHistory();
}
async function movePage(from, to) {
  if (!pdfLibDoc || from < 0 || from >= pageCount || to < 0 || to >= pageCount || from === to) return;
  pushUndo();
  const order = [];
  for (let i = 0; i < pageCount; i++) if (i !== from) order.push(i);
  order.splice(to, 0, from);

  const newDoc = await PDFLib.PDFDocument.create();
  const copied = await newDoc.copyPages(pdfLibDoc, order);
  copied.forEach(p => newDoc.addPage(p));

  const newOps = new Map();
  order.forEach((oldIdx, newIdx) => newOps.set(newIdx, cloneOps(getOpsRaw(oldIdx))));
  pageOps = newOps;
  workingBytes = new Uint8Array(await newDoc.save()).slice();
  await reloadFromWorking();
  post('structure-updated', { pageCount, pageIndex: to, reason: 'move' });
  postHistory();
}
async function mergePdf(buffer) {
  if (!pdfLibDoc) return;
  pushUndo();
  const other = await PDFLib.PDFDocument.load(buffer);
  const idxs = other.getPages().map((_, i) => i);
  const copied = await pdfLibDoc.copyPages(other, idxs);
  const oldCount = pageCount;
  copied.forEach(p => pdfLibDoc.addPage(p));
  await saveAndReload();
  for (let i = oldCount; i < pageCount; i++) ensureOps(i);
  post('structure-updated', { pageCount, reason: 'merge' });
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
          if (subtype === PDFLib.PDFName.of('Image')) keys.push(key);
        }
        for (const key of keys) { xObjects.delete(key); removed++; }
      }
    }
  } catch (e) {
    post('error', { message: 'Gagal membaca resource gambar: ' + e.message });
    undoStack.pop(); postHistory(); return;
  }
  if (removed === 0) {
    undoStack.pop(); postHistory();
    post('info', { message: 'Tidak ada gambar XObject di halaman ini' });
    return;
  }
  await saveAndReload();
  post('images-removed', { pageIndex, removed, pageCount });
  postHistory();
}

async function extractPage(pageIndex) {
  if (!pdfLibDoc || pageIndex < 0 || pageIndex >= pageCount) return;
  const doc = await PDFLib.PDFDocument.create();
  const [p] = await doc.copyPages(pdfLibDoc, [pageIndex]);
  doc.addPage(p);
  const bytes = new Uint8Array(await doc.save()).slice();
  post('exported', { bytes: bytes.buffer, target: 'extract', pageIndex }, [bytes.buffer]);
}

async function undo() {
  if (!undoStack.length) return;
  redoStack.push(snapshot());
  const snap = undoStack.pop();
  workingBytes = snap.bytes.slice();
  restoreOpsMap(snap.ops);
  docOps = JSON.parse(JSON.stringify(snap.docOps));
  await reloadFromWorking();
  post('restored', { pageCount });
  post('doc-ops-updated', { docOps });
  post('metadata-updated', { metadata: getMetadata() });
  postHistory();
}
async function redo() {
  if (!redoStack.length) return;
  undoStack.push(snapshot());
  const snap = redoStack.pop();
  workingBytes = snap.bytes.slice();
  restoreOpsMap(snap.ops);
  docOps = JSON.parse(JSON.stringify(snap.docOps));
  await reloadFromWorking();
  post('restored', { pageCount });
  post('doc-ops-updated', { docOps });
  post('metadata-updated', { metadata: getMetadata() });
  postHistory();
}

async function setMetadata(metadata) {
  if (!pdfLibDoc) return;
  pushUndo();
  if (metadata.title !== undefined) pdfLibDoc.setTitle(metadata.title || '');
  if (metadata.author !== undefined) pdfLibDoc.setAuthor(metadata.author || '');
  if (metadata.subject !== undefined) pdfLibDoc.setSubject(metadata.subject || '');
  if (metadata.keywords !== undefined) pdfLibDoc.setKeywords(metadata.keywords ? metadata.keywords.split(',').map(s => s.trim()) : []);
  if (metadata.creator !== undefined) pdfLibDoc.setCreator(metadata.creator || '');
  if (metadata.producer !== undefined) pdfLibDoc.setProducer(metadata.producer || '');
  await saveAndReload();
  post('metadata-updated', { metadata: getMetadata() });
  postHistory();
}

function setDocOps(data) {
  if (data.watermark) docOps.watermark = { ...docOps.watermark, ...data.watermark };
  if (data.pageNumbers) docOps.pageNumbers = { ...docOps.pageNumbers, ...data.pageNumbers };
  post('doc-ops-updated', { docOps });
}

async function searchPdf(query, caseSensitive) {
  const q = String(query || '');
  if (!q.trim() || !pdfjsDoc) { post('search-results', { query: q, results: [] }); return; }
  const needle = caseSensitive ? q : q.toLowerCase();
  const results = [];
  for (let i = 0; i < pageCount; i++) {
    const page = await pdfjsDoc.getPage(i + 1);
    const tc = await page.getTextContent();
    for (const item of tc.items || []) {
      if (!item.str) continue;
      const hay = caseSensitive ? item.str : item.str.toLowerCase();
      let idx = hay.indexOf(needle);
      while (idx !== -1) {
        const [a, b, c, d, e, f] = item.transform;
        const fs = Math.hypot(a, b) || item.height || 12;
        const th = Math.hypot(c, d) || fs;
        const ux = [a / fs, b / fs];
        const uy = [c / fs, d / fs];
        const totalW = item.width > 0 ? item.width : fs * (item.str.length || 1) * 0.5;
        const len = Math.max(item.str.length, 1);
        const startFrac = idx / len;
        const matchFrac = needle.length / len;
        const sx = e + ux[0] * totalW * startFrac;
        const sy = f + ux[1] * totalW * startFrac;
        const ex = e + ux[0] * totalW * (startFrac + matchFrac);
        const ey = f + ux[1] * totalW * (startFrac + matchFrac);
        const p0 = { x: sx, y: sy };
        const p1 = { x: ex, y: ey };
        const p2 = { x: ex + uy[0] * th, y: ey + uy[1] * th };
        const p3 = { x: sx + uy[0] * th, y: sy + uy[1] * th };
        const bbox = {
          minX: Math.min(p0.x, p1.x, p2.x, p3.x), minY: Math.min(p0.y, p1.y, p2.y, p3.y),
          maxX: Math.max(p0.x, p1.x, p2.x, p3.x), maxY: Math.max(p0.y, p1.y, p2.y, p3.y),
        };
        results.push({
          pageIndex: i,
          text: item.str,
          match: item.str.substr(idx, needle.length),
          index: idx,
          bbox,
        });
        if (results.length >= 500) { post('search-results', { query: q, results }); return; }
        idx = hay.indexOf(needle, idx + Math.max(needle.length, 1));
      }
    }
  }
  post('search-results', { query: q, results });
}

function getNotesList() {
  const out = [];
  for (const [pageIndex, ops] of pageOps.entries()) {
    for (const n of ops.notes || []) out.push({ pageIndex, ...n });
  }
  post('notes-list', { notes: out });
}

// ---------- Export ----------
function dataUrlToUint8(dataUrl) {
  const base64 = dataUrl.split(',')[1];
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function hexToRgb(hex) {
  if (!hex) return undefined;
  const n = parseInt(String(hex).replace('#', ''), 16);
  return PDFLib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}
function drawCenterRect(page, obj, opts) {
  const rot = obj.rotationDeg || 0;
  const th = rot * Math.PI / 180;
  const cos = Math.cos(th), sin = Math.sin(th);
  const w = obj.width || 0, h = obj.height || 0;
  const dx = (w / 2) * cos - (h / 2) * sin;
  const dy = (w / 2) * sin + (h / 2) * cos;
  const x = (obj.centerX || 0) - dx;
  const y = (obj.centerY || 0) - dy;
  const options = { x, y, width: w, height: h, rotate: PDFLib.degrees(rot) };
  if (opts.color) options.color = hexToRgb(opts.color);
  if (opts.opacity !== undefined) options.opacity = opts.opacity;
  if (opts.borderColor) {
    options.borderColor = hexToRgb(opts.borderColor);
    options.borderWidth = opts.borderWidth || 1;
    if (opts.borderOpacity !== undefined) options.borderOpacity = opts.borderOpacity;
  }
  page.drawRectangle(options);
}

async function exportPdf(target) {
  if (!workingBytes) { post('error', { message: 'Belum ada PDF yang dimuat' }); return; }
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
  const helvetica = await getFont(false, false);

  for (let pageIndex = 0; pageIndex < doc.getPageCount(); pageIndex++) {
    const page = doc.getPage(pageIndex);
    const ops = getOpsRaw(pageIndex);
    const pageW = page.getWidth(), pageH = page.getHeight();

    // Redactions
    for (const r of ops.redactions) {
      drawCenterRect(page, r, { color: r.fillColor || '#000000', opacity: r.opacity ?? 1 });
    }
    // Highlights
    for (const h of ops.highlights) {
      drawCenterRect(page, h, { color: h.color || '#ffe066', opacity: h.opacity ?? 0.45 });
    }
    // Shapes
    for (const s of ops.shapes) {
      if (s.type === 'rect') {
        const opts = { borderColor: s.strokeColor || '#000000', borderWidth: s.lineWidth || 1, borderOpacity: s.opacity ?? 1 };
        if (s.fillColor) { opts.color = s.fillColor; opts.opacity = s.opacity ?? 1; }
        drawCenterRect(page, s, opts);
      } else if (s.type === 'ellipse') {
        const opts = {
          x: s.centerX, y: s.centerY,
          xScale: (s.width || 1) / 2, yScale: (s.height || 1) / 2,
          rotate: PDFLib.degrees(s.rotationDeg || 0),
          borderColor: hexToRgb(s.strokeColor || '#000000'),
          borderWidth: s.lineWidth || 1,
          borderOpacity: s.opacity ?? 1,
        };
        if (s.fillColor) { opts.color = hexToRgb(s.fillColor); opts.opacity = s.opacity ?? 1; }
        page.drawEllipse(opts);
      } else if (s.type === 'line' || s.type === 'arrow') {
        const color = hexToRgb(s.strokeColor || '#000000');
        const opacity = s.opacity ?? 1;
        const thickness = s.lineWidth || 1;
        page.drawLine({ start: { x: s.x1, y: s.y1 }, end: { x: s.x2, y: s.y2 }, thickness, color, opacity });
        if (s.type === 'arrow') {
          const ang = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
          const len = Math.max(8, thickness * 3);
          for (const spread of [-0.5, 0.5]) {
            const bx = s.x2 - len * Math.cos(ang + spread);
            const by = s.y2 - len * Math.sin(ang + spread);
            page.drawLine({ start: { x: s.x2, y: s.y2 }, end: { x: bx, y: by }, thickness, color, opacity });
          }
        }
      }
    }
    // Drawings
    for (const d of ops.drawings) {
      const pts = d.points || [];
      const color = hexToRgb(d.color || '#c0392b');
      const thickness = d.lineWidth || 1;
      const opacity = d.opacity ?? 1;
      for (let i = 1; i < pts.length; i++) {
        page.drawLine({ start: pts[i - 1], end: pts[i], thickness, color, opacity });
      }
    }
    // Images
    for (const img of ops.images) {
      try {
        const bytes = dataUrlToUint8(img.dataUrl);
        const embedded = img.dataUrl.startsWith('data:image/png') ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
        const theta = (img.rotationDeg || 0) * Math.PI / 180;
        const cos = Math.cos(theta), sin = Math.sin(theta);
        const w = img.width, h = img.height;
        const dx = (w / 2) * cos - (h / 2) * sin;
        const dy = (w / 2) * sin + (h / 2) * cos;
        page.drawImage(embedded, {
          x: img.centerX - dx, y: img.centerY - dy, width: w, height: h,
          rotate: PDFLib.degrees(img.rotationDeg || 0),
          opacity: img.opacity ?? 1,
        });
      } catch (_) {}
    }
    // Texts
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
          x: px, y: py, size: fs, font,
          color: hexToRgb(t.color || '#223b54'),
          rotate: PDFLib.degrees(t.rotationDeg || 0),
          opacity: t.opacity ?? 1,
        });
      }
    }
    // Notes
    for (const n of ops.notes) {
      const lines = n.lines || wrapNoteLines(n.text || '', n.width - 8, n.fontSize);
      const h = n.height || lines.length * n.fontSize * 1.35 + 8;
      page.drawRectangle({
        x: n.x, y: n.yTop - h, width: n.width, height: h,
        color: hexToRgb(n.color || '#ffe066'), opacity: 0.85,
        borderColor: hexToRgb('#8a6d3b'), borderWidth: 0.8,
      });
      for (let i = 0; i < lines.length; i++) {
        page.drawText(lines[i], {
          x: n.x + 4, y: n.yTop - n.fontSize - 3 - i * n.fontSize * 1.35,
          size: n.fontSize, font: helvetica, color: hexToRgb('#3a2f0b'), opacity: 1,
        });
      }
    }
    // Watermark
    const wm = docOps.watermark;
    if (wm && wm.enabled && wm.text) {
      const font = helvetica;
      const size = wm.fontSize || 48;
      const theta = (wm.rotationDeg || -45) * Math.PI / 180;
      const cos = Math.cos(theta), sin = Math.sin(theta);
      const lineH = size * 1.25;
      const lines = String(wm.text).split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        const w = font.widthOfTextAtSize(line, size);
        const cx = pageW / 2 + i * Math.sin(theta) * lineH;
        const cy = pageH / 2 - i * Math.cos(theta) * lineH;
        const x = cx - (w / 2) * cos;
        const y = cy - (w / 2) * sin;
        page.drawText(line, {
          x, y, size, font,
          color: hexToRgb(wm.color || '#888888'),
          opacity: wm.opacity ?? 0.25,
          rotate: PDFLib.degrees(wm.rotationDeg || -45),
        });
      }
    }
    // Page numbers
    const pn = docOps.pageNumbers;
    if (pn && pn.enabled) {
      const font = helvetica;
      const size = pn.fontSize || 10;
      const n = (pn.start ?? 1) + pageIndex;
      const total = (pn.start ?? 1) + pageCount - 1;
      const label = String(pn.format || 'Halaman {n} dari {total}')
        .replace(/\{n\}/g, String(n)).replace(/\{total\}/g, String(total));
      const w = font.widthOfTextAtSize(label, size);
      let x = 30, y = 20;
      switch (pn.position) {
        case 'bottom-center': x = (pageW - w) / 2; y = 20; break;
        case 'bottom-right': x = pageW - w - 30; y = 20; break;
        case 'bottom-left': x = 30; y = 20; break;
        case 'top-center': x = (pageW - w) / 2; y = pageH - 20 - size; break;
        case 'top-right': x = pageW - w - 30; y = pageH - 20 - size; break;
        case 'top-left': x = 30; y = pageH - 20 - size; break;
      }
      page.drawText(label, { x, y, size, font, color: hexToRgb(pn.color || '#333333'), opacity: 1 });
    }
  }

  const saved = await doc.save();
  const bytes = new Uint8Array(saved).slice();
  post('exported', { bytes: bytes.buffer, target: target || 'download' }, [bytes.buffer]);
}

// ---------- Router ----------
self.onmessage = async (e) => {
  const { type, ...data } = e.data;
  try {
    switch (type) {
      case 'load': await loadPdf(data.buffer); break;
      case 'new-blank': {
        const d = await PDFLib.PDFDocument.create();
        d.addPage([595.28, 841.89]);
        const b = new Uint8Array(await d.save()).slice();
        await loadPdf(b.buffer);
        break;
      }
      case 'render': await renderPage(data.pageIndex, data.scale || 1.5); break;
      case 'thumbnail': enqueueThumb(data.pageIndex, data.scale || 0.25); break;
      case 'add-text': addText(data.pageIndex, data.overlay); break;
      case 'replace-text': replaceText(data.pageIndex, data.rect, data.overlay); break;
      case 'add-image': addImage(data.pageIndex, data.image); break;
      case 'add-shape': addShape(data.pageIndex, data.shape); break;
      case 'add-drawing': addDrawing(data.pageIndex, data.drawing); break;
      case 'add-redaction': addRedaction(data.pageIndex, data.redaction); break;
      case 'add-highlight': addHighlight(data.pageIndex, data.highlight); break;
      case 'add-note': addNote(data.pageIndex, data.note); break;
      case 'delete-object': deleteObject(data.pageIndex, data.kind, data.id); break;
      case 'clear-overlays': clearOverlays(data.pageIndex); break;
      case 'rotate': await rotatePage(data.pageIndex, data.delta); break;
      case 'delete-page': await deletePage(data.pageIndex); break;
      case 'insert-page': await insertBlankPage(data.afterIndex); break;
      case 'duplicate-page': await duplicatePage(data.pageIndex); break;
      case 'move-page': await movePage(data.from, data.to); break;
      case 'merge-pdf': await mergePdf(data.buffer); break;
      case 'extract-page': await extractPage(data.pageIndex); break;
      case 'remove-embedded-images': await removeEmbeddedImages(data.pageIndex); break;
      case 'undo': await undo(); break;
      case 'redo': await redo(); break;
      case 'export': await exportPdf(data.target); break;
      case 'search': await searchPdf(data.query, !!data.caseSensitive); break;
      case 'get-metadata': post('metadata-updated', { metadata: getMetadata() }); break;
      case 'set-metadata': await setMetadata(data.metadata || {}); break;
      case 'set-doc-ops': setDocOps(data); break;
      case 'get-notes': getNotesList(); break;
      default: post('error', { message: `Perintah tidak dikenal: ${type}` });
    }
  } catch (err) {
    post('error', { message: err.message || String(err), stack: err.stack });
  }
};
