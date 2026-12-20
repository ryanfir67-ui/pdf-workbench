// ============================================================
// worker.js — PDF Editor Core (pdf.js + pdf-lib)
// Semua parsing, render, edit PDF terjadi di worker ini
// ============================================================

// Memuat dependensi via CDN. Untuk mode offline, unduh kedua script
// ke folder lokal dan ubah importScripts ke path relatif.
importScripts(
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf-lib/1.17.1/pdf-lib.min.js'
);

pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

// ---------- State ----------
let pdfjsDoc = null;        // dokumen pdf.js (render + ekstraksi teks)
let pdfLibDoc = null;       // dokumen pdf-lib (edit + ekspor)
let originalBytes = null;   // salinan byte asli
let pageCount = 0;

// Rekaman operasi overlay per halaman
// ops = { texts: [], images: [], redactions: [] }
let pageOps = new Map();

// ---------- Utilitas ----------
function post(type, payload = {}) {
  self.postMessage({ type, ...payload });
}

function ensureOps(pageIndex) {
  if (!pageOps.has(pageIndex)) {
    pageOps.set(pageIndex, { texts: [], images: [], redactions: [] });
  }
  return pageOps.get(pageIndex);
}

// Konversi koordinat canvas ke koordinat PDF (origin kiri-bawah)
function toPdfPoint(page, viewport, canvasX, canvasY) {
  const { width, height } = page.getViewport({ scale: 1 });
  const scale = viewport.scale;
  return {
    x: canvasX / scale,
    y: height - canvasY / scale,
    pageWidth: width,
    pageHeight: height,
  };
}

// ---------- Muat PDF ----------
async function loadPdf(buffer) {
  originalBytes = new Uint8Array(buffer).slice(); // simpan salinan asli

  const loadingTask = pdfjsLib.getDocument({ data: originalBytes.slice() });
  pdfjsDoc = await loadingTask.promise;
  pageCount = pdfjsDoc.numPages;

  pdfLibDoc = await PDFLib.PDFDocument.load(originalBytes.slice());
  pageOps = new Map();

  post('loaded', { pageCount });
}

// ---------- Render halaman ----------
async function renderPage(pageIndex, scale) {
  const page = await pdfjsDoc.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale });

  const canvas = new OffscreenCanvas(
    Math.floor(viewport.width),
    Math.floor(viewport.height)
  );
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport }).promise;

  // Ekstrak item teks untuk layer klik teks di main thread
  const textContent = await page.getTextContent();
  const textItems = textContent.items.map(item => ({
    str: item.str,
    transform: item.transform,       // [a,b,c,d,e,f]
    width: item.width,
    height: item.height,
    fontName: item.fontName,
  }));

  const bitmap = canvas.transferToImageBitmap();
  post('rendered', {
    pageIndex,
    bitmap,
    width: viewport.width,
    height: viewport.height,
    scale,
    textItems,
    pageWidth: page.view[2],
    pageHeight: page.view[3],
  }, [bitmap]);
}

// ---------- Tambah overlay teks ----------
function addTextOverlay(pageIndex, data) {
  // data: { x, y, width, height, text, fontSize, color,
  //         bold, originalText? }
  const ops = ensureOps(pageIndex);
  ops.texts.push(data);
  post('ops-updated', { pageIndex, ops: serializeOps(ops) });
}

// Catat redaksi (menghapus teks asli via kotak putih)
function addRedaction(pageIndex, rect) {
  // rect: { x, y, width, height } dalam koordinat PDF
  const ops = ensureOps(pageIndex);
  ops.redactions.push(rect);
  post('ops-updated', { pageIndex, ops: serializeOps(ops) });
}

// ---------- Tambah gambar ----------
function addImageOverlay(pageIndex, data) {
  // data: { x, y, width, height, dataUrl }
  const ops = ensureOps(pageIndex);
  ops.images.push(data);
  post('ops-updated', { pageIndex, ops: serializeOps(ops) });
}

// ---------- Hapus gambar ----------
async function removeImages(pageIndex, imageIndex = null) {
  const page = pdfLibDoc.getPage(pageIndex);
  const resources = page.node.Resources();
  if (!resources) {
    post('info', { message: 'Halaman ini tidak punya resource gambar' });
    return;
  }

  const xObjects = resources.lookup(PDFLib.PDFName.of('XObject'));
  if (!xObjects || !xObjects.entries) {
    post('info', { message: 'Objek gambar tidak ditemukan' });
    return;
  }

  let removed = 0;
  const toDelete = [];

  for (const [key, ref] of xObjects.entries()) {
    const obj = pdfLibDoc.context.lookup(ref);
    if (!obj) continue;
    const subtype = obj.dictionary?.get(PDFLib.PDFName.of('Subtype'));
    if (subtype === PDFLib.PDFName.of('Image')) {
      if (imageIndex === null || removed === imageIndex) {
        toDelete.push(ref);
        removed++;
        if (imageIndex !== null) break;
      }
    }
  }

  for (const ref of toDelete) {
    try {
      pdfLibDoc.context.delete(ref);
    } catch (_) {
      // XObject bersama mungkin gagal dihapus — fallback ke kotak putih
      const rect = { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() };
      ensureOps(pageIndex).redactions.push(rect);
    }
  }

  post('images-removed', { pageIndex, removed });
  await renderPage(pageIndex, 1.5);
}

// ---------- Operasi halaman: rotasi / hapus / sisipkan ----------
function rotatePage(pageIndex, degrees) {
  const page = pdfLibDoc.getPage(pageIndex);
  page.setRotation(PDFLib.degrees(degrees));
  post('page-rotated', { pageIndex, degrees });
  renderPage(pageIndex, 1.5);
}

function deletePage(pageIndex) {
  pdfLibDoc.removePage(pageIndex);
  pageOps.delete(pageIndex);
  // Re-index operasi halaman berikutnya
  const newOps = new Map();
  for (const [k, v] of pageOps.entries()) {
    if (k < pageIndex) newOps.set(k, v);
    else newOps.set(k - 1, v);
  }
  pageOps = newOps;
  pageCount = pdfLibDoc.getPageCount();

  post('page-deleted', { pageIndex, pageCount });
}

async function insertBlankPage(afterIndex) {
  const refPage = pdfLibDoc.getPage(afterIndex);
  const newPage = pdfLibDoc.insertPage(afterIndex + 1, [refPage.getWidth(), refPage.getHeight()]);
  pageCount = pdfLibDoc.getPageCount();
  post('page-inserted', { afterIndex, pageCount });
}

// ---------- Ekspor PDF ----------
async function exportPdf() {
  // Muat ulang dari byte asli agar halaman yang tidak diubah tetap utuh
  const doc = await PDFLib.PDFDocument.load(originalBytes.slice());
  const helvetica = await doc.embedFont(PDFLib.StandardFonts.Helvetica);

  for (const [pageIndex, ops] of pageOps.entries()) {
    const page = doc.getPage(pageIndex);
    const pageWidth = page.getWidth();
    const pageHeight = page.getHeight();

    // 1. Redaksi (kotak putih penutup)
    for (const rect of ops.redactions) {
      page.drawRectangle({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        color: PDFLib.rgb(1, 1, 1),
        opacity: 1,
      });
    }

    // 2. Gambar
    for (const img of ops.images) {
      try {
        const bytes = dataUrlToUint8(img.dataUrl);
        let image;
        if (img.dataUrl.startsWith('data:image/png')) {
          image = await doc.embedPng(bytes);
        } else {
          image = await doc.embedJpg(bytes);
        }
        page.drawImage(image, {
          x: img.x,
          y: img.y,
          width: img.width,
          height: img.height,
        });
      } catch (e) {
        // Gagal satu gambar tidak menghentikan ekspor
      }
    }

    // 3. Teks
    for (const t of ops.texts) {
      const font = t.bold
        ? await doc.embedFont(PDFLib.StandardFonts.HelveticaBold)
        : helvetica;
      const text = t.text || '';
      if (!text) continue;

      const lines = text.split('\n');
      let currentY = t.y;
      for (const line of lines) {
        page.drawText(line, {
          x: t.x,
          y: currentY,
          size: t.fontSize || 12,
          font,
          color: hexToRgb(t.color || '#223b54'),
          lineHeight: (t.fontSize || 12) * 1.3,
        });
        currentY -= (t.fontSize || 12) * 1.3;
      }
    }
  }

  const bytes = await doc.save();
  post('exported', { bytes: bytes.buffer }, [bytes.buffer]);
}

// ---------- Utilitas ----------
function dataUrlToUint8(dataUrl) {
  const base64 = dataUrl.split(',')[1];
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hexToRgb(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return PDFLib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function serializeOps(ops) {
  return {
    texts: ops.texts,
    images: ops.images.map(i => ({ ...i, dataUrl: undefined })), // hindari kirim string besar
    redactions: ops.redactions,
  };
}

// ---------- Router pesan ----------
self.onmessage = async (e) => {
  const { type, ...data } = e.data;
  try {
    switch (type) {
      case 'load':       await loadPdf(data.buffer); break;
      case 'render':     await renderPage(data.pageIndex, data.scale); break;
      case 'add-text':   addTextOverlay(data.pageIndex, data.overlay); break;
      case 'redact':     addRedaction(data.pageIndex, data.rect); break;
      case 'add-image':  addImageOverlay(data.pageIndex, data.image); break;
      case 'remove-images': await removeImages(data.pageIndex, data.imageIndex); break;
      case 'rotate':     rotatePage(data.pageIndex, data.degrees); break;
      case 'delete-page': deletePage(data.pageIndex); break;
      case 'insert-page': await insertBlankPage(data.afterIndex); break;
      case 'export':     await exportPdf(); break;
      default: post('error', { message: `Perintah tidak dikenal: ${type}` });
    }
  } catch (err) {
    post('error', { message: err.message, stack: err.stack });
  }
};