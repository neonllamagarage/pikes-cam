/**
 * Cloudflare R2 helpers:
 * - Live prefix listing (eliminates R2_Media_Cache read-modify-write race conditions)
 * - Deterministic overwrite PUT for single-slot NLG media (zero auto-expire rules)
 */

export async function listR2Prefix(env, prefix) {
  if (!env.NLG_MEDIA_BUCKET) {
    throw new Error('NLG_MEDIA_BUCKET R2 binding is not configured');
  }

  const listed = await env.NLG_MEDIA_BUCKET.list({
    prefix: prefix || '',
    limit: 500,
  });

  return (listed.objects || []).map((obj) => ({
    key: obj.key,
    size: obj.size,
    uploaded: obj.uploaded ? obj.uploaded.toISOString() : null,
    etag: obj.httpEtag || obj.etag,
  }));
}

export async function putR2Object(env, key, body, contentType) {
  if (!env.NLG_MEDIA_BUCKET) {
    throw new Error('NLG_MEDIA_BUCKET R2 binding is not configured');
  }
  if (!key || key.includes('..')) {
    throw new Error('Invalid R2 object key');
  }

  const obj = await env.NLG_MEDIA_BUCKET.put(key, body, {
    httpMetadata: {
      contentType: contentType || 'application/octet-stream',
    },
  });

  return {
    key: obj.key,
    size: obj.size,
    etag: obj.httpEtag || obj.etag,
  };
}
