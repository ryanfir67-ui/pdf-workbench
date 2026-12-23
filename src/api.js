// ============================================================
// src/api.js — PDF Workbench API (R2 storage02, shared with drive.ryy.my.id)
// ============================================================

const KEY_PREFIX = '';
const ALLOWED_EXTS = ['.pdf'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/api/upload' && request.method === 'POST') return await handleUpload(request, env);
      if (path === '/api/files' && request.method === 'GET') return await handleList(env);
      if (path.startsWith('/api/file/') && request.method === 'GET') {
        const key = decodeURIComponent(path.slice('/api/file/'.length));
        return await handleDownload(env, key);
      }
      if (path.startsWith('/api/delete/') && request.method === 'DELETE') {
        const key = decodeURIComponent(path.slice('/api/delete/'.length));
        return await handleDelete(env, key);
      }
      if (path === '/api/config' && request.method === 'GET') return await handleConfig(env);
      if (path === '/api/debug/list-raw' && request.method === 'GET') return await handleDebugList(env);
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return json({ error: 'Not found' }, 404);
    } catch (err) {
      return json({ error: err.message || 'Internal error' }, 500);
    }
  },
};

async function handleUpload(request, env) {
  if (!env.PDF_BUCKET) return json({ error: 'Binding R2 PDF_BUCKET tidak ditemukan' }, 500);

  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') return json({ error: 'Field "file" harus berupa file PDF' }, 400);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const originalName = file.name || 'upload.pdf';
  const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_');

  let key = `${KEY_PREFIX}${safeName}`;
  let counter = 1;
  while (await env.PDF_BUCKET.head(key)) {
    const base = safeName.replace(/\.pdf$/i, '');
    const ext = safeName.match(/\.pdf$/i) ? '.pdf' : '';
    key = `${KEY_PREFIX}${base}-${counter}${ext}`;
    counter++;
    if (counter > 100) { key = `${KEY_PREFIX}${Date.now()}-${safeName}`; break; }
  }

  await env.PDF_BUCKET.put(key, bytes, {
    httpMetadata: { contentType: 'application/pdf', contentDisposition: `attachment; filename="${safeName}"` },
    customMetadata: { originalName, uploadedAt: new Date().toISOString(), source: 'pdf-workbench' },
  });

  return json({ ok: true, key, name: originalName, size: bytes.length, url: `/api/file/${encodeURIComponent(key)}` });
}

async function handleList(env) {
  if (!env.PDF_BUCKET) return json({ error: 'Binding R2 PDF_BUCKET tidak ditemukan' }, 500);

  const allObjects = [];
  let cursor = undefined;
  for (let page = 0; page < 10; page++) {
    const listed = await env.PDF_BUCKET.list({ limit: 500, cursor });
    allObjects.push(...(listed.objects || []));
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }

  const files = allObjects
    .filter(obj => ALLOWED_EXTS.some(ext => obj.key.toLowerCase().endsWith(ext)))
    .map(obj => ({
      key: obj.key,
      name: obj.customMetadata?.originalName || obj.key.split('/').pop(),
      size: obj.size,
      uploaded: obj.uploaded ? obj.uploaded.toISOString() : null,
      url: `/api/file/${encodeURIComponent(obj.key)}`,
    }))
    .sort((a, b) => (b.uploaded || '').localeCompare(a.uploaded || ''));

  return json({ files });
}

async function handleDownload(env, key) {
  if (!env.PDF_BUCKET) return json({ error: 'Binding R2 PDF_BUCKET tidak ditemukan' }, 500);
  if (!key) return json({ error: 'Key kosong' }, 400);
  const object = await env.PDF_BUCKET.get(key);
  if (!object) return json({ error: 'File tidak ditemukan' }, 404);

  const headers = new Headers();
  headers.set('content-type', object.httpMetadata?.contentType || 'application/pdf');
  headers.set('content-disposition', object.httpMetadata?.contentDisposition || `inline; filename="${key.split('/').pop()}"`);
  headers.set('cache-control', 'private, max-age=60');
  if (object.httpEtag) headers.set('etag', object.httpEtag);
  return new Response(object.body, { headers });
}

async function handleDelete(env, key) {
  if (!env.PDF_BUCKET) return json({ error: 'Binding R2 PDF_BUCKET tidak ditemukan' }, 500);
  if (!key) return json({ error: 'Key kosong' }, 400);
  await env.PDF_BUCKET.delete(key);
  return json({ ok: true, deleted: key });
}

async function handleConfig(env) {
  const listed = await env.PDF_BUCKET.list({ limit: 10 });
  return json({
    keyPrefix: KEY_PREFIX,
    allowedExts: ALLOWED_EXTS,
    bucketBinding: env.PDF_BUCKET ? 'OK' : 'MISSING',
    sampleKeys: (listed.objects || []).slice(0, 5).map(o => o.key),
  });
}

async function handleDebugList(env) {
  const listed = await env.PDF_BUCKET.list({ limit: 100 });
  return json({
    keyPrefix: KEY_PREFIX,
    count: (listed.objects || []).length,
    truncated: listed.truncated || false,
    objects: (listed.objects || []).map(o => ({
      key: o.key, size: o.size,
      uploaded: o.uploaded ? o.uploaded.toISOString() : null,
      customMeta: o.customMetadata || null,
    })),
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}
