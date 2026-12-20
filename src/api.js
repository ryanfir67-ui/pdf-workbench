// ============================================================
// src/api.js — Backend Cloudflare Worker (R2 Storage API)
// Route: /api/upload, /api/files, /api/file/:key, /api/delete/:key
// ============================================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/api/upload' && request.method === 'POST') {
        return await handleUpload(request, env);
      }
      if (path === '/api/files' && request.method === 'GET') {
        return await handleList(env);
      }
      if (path.startsWith('/api/file/') && request.method === 'GET') {
        const key = decodeURIComponent(path.slice('/api/file/'.length));
        return await handleDownload(env, key);
      }
      if (path.startsWith('/api/delete/') && request.method === 'DELETE') {
        const key = decodeURIComponent(path.slice('/api/delete/'.length));
        return await handleDelete(env, key);
      }
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return json({ error: 'Not found' }, 404);
    } catch (err) {
      return json({ error: err.message || 'Internal error' }, 500);
    }
  },
};

async function handleUpload(request, env) {
  if (!env.PDF_BUCKET) {
    return json({ error: 'Binding R2 PDF_BUCKET tidak ditemukan' }, 500);
  }

  const form = await request.formData();
  const file = form.get('file');

  if (!file || typeof file === 'string') {
    return json({ error: 'Field "file" harus berupa file PDF' }, 400);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const originalName = file.name || 'upload.pdf';
  const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const key = `pdfs/${Date.now()}-${safeName}`;

  await env.PDF_BUCKET.put(key, bytes, {
    httpMetadata: {
      contentType: 'application/pdf',
      contentDisposition: `attachment; filename="${safeName}"`,
    },
    customMetadata: {
      originalName,
      uploadedAt: new Date().toISOString(),
    },
  });

  return json({
    ok: true,
    key,
    name: originalName,
    size: bytes.length,
    url: `/api/file/${encodeURIComponent(key)}`,
  });
}

async function handleList(env) {
  if (!env.PDF_BUCKET) {
    return json({ error: 'Binding R2 PDF_BUCKET tidak ditemukan' }, 500);
  }

  const listed = await env.PDF_BUCKET.list({ prefix: 'pdfs/', limit: 100 });
  const files = listed.objects.map(obj => ({
    key: obj.key,
    name: obj.customMetadata?.originalName || obj.key.split('/').pop(),
    size: obj.size,
    uploaded: obj.uploaded ? obj.uploaded.toISOString() : null,
    url: `/api/file/${encodeURIComponent(obj.key)}`,
  }));

  return json({ files });
}

async function handleDownload(env, key) {
  if (!env.PDF_BUCKET) {
    return json({ error: 'Binding R2 PDF_BUCKET tidak ditemukan' }, 500);
  }
  if (!key) return json({ error: 'Key kosong' }, 400);

  const object = await env.PDF_BUCKET.get(key);
  if (!object) return json({ error: 'File tidak ditemukan' }, 404);

  const headers = new Headers();
  headers.set('content-type', object.httpMetadata?.contentType || 'application/pdf');
  headers.set(
    'content-disposition',
    object.httpMetadata?.contentDisposition || `attachment; filename="${key.split('/').pop()}"`
  );
  headers.set('cache-control', 'private, max-age=60');
  if (object.httpEtag) headers.set('etag', object.httpEtag);

  return new Response(object.body, { headers });
}

async function handleDelete(env, key) {
  if (!env.PDF_BUCKET) {
    return json({ error: 'Binding R2 PDF_BUCKET tidak ditemukan' }, 500);
  }
  if (!key) return json({ error: 'Key kosong' }, 400);

  await env.PDF_BUCKET.delete(key);
  return json({ ok: true, deleted: key });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
