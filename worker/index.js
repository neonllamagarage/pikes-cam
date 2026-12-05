import { fetchDropsSheet, initiateDriveResumableUpload } from './google.js';
import { listR2Prefix, putR2Object } from './r2.js';

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Studio-Pin, X-Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonResponse(data, status = 200, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(request),
    },
  });
}

function verifyPin(request, env) {
  const expected = env.STUDIO_PIN || '9514';
  const provided = request.headers.get('X-Studio-Pin') || '';
  return provided === expected;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // Health check
    if (path === '/api/health') {
      return jsonResponse({ ok: true, service: 'llamacam-api' }, 200, request);
    }

    // Studio PIN verification
    if (path === '/api/auth/verify' && request.method === 'POST') {
      try {
        const body = await request.json();
        const expected = env.STUDIO_PIN || '9514';
        const valid = String(body.pin || '') === expected;
        return jsonResponse({ success: valid }, valid ? 200 : 401, request);
      } catch {
        return jsonResponse({ success: false, error: 'Invalid JSON' }, 400, request);
      }
    }

    // All other /api/* routes require valid Studio PIN
    if (path.startsWith('/api/') && !verifyPin(request, env)) {
      return jsonResponse({ success: false, error: 'Unauthorized: Invalid Studio PIN' }, 401, request);
    }

    try {
      // =========================================================================
      // DOMAIN 1: NEON LLAMA GARAGE (NLG) — Strictly isolated from Pike's 13
      // =========================================================================
      if (path === '/api/nlg/drops' && request.method === 'GET') {
        const drops = await fetchDropsSheet(env);
        return jsonResponse({ success: true, drops }, 200, request);
      }

      if (path === '/api/nlg/r2/list' && request.method === 'GET') {
        const prefix = url.searchParams.get('prefix') || '';
        const objects = await listR2Prefix(env, prefix);
        return jsonResponse({ success: true, prefix, objects }, 200, request);
      }

      if (path === '/api/nlg/r2/upload' && request.method === 'PUT') {
        const key = url.searchParams.get('key');
        if (!key) {
          return jsonResponse({ success: false, error: 'Missing key parameter' }, 400, request);
        }
        const contentType = request.headers.get('Content-Type') || 'image/jpeg';
        const result = await putR2Object(env, key, request.body, contentType);
        return jsonResponse({ success: true, object: result }, 200, request);
      }

      if (path === '/api/nlg/drive/resumable' && request.method === 'POST') {
        const body = await request.json();
        const origin = request.headers.get('Origin') || '';
        const session = await initiateDriveResumableUpload(env, {
          fileName: body.fileName,
          mimeType: body.mimeType,
          fileSize: body.fileSize,
          origin,
        });
        return jsonResponse({ success: true, ...session }, 200, request);
      }

      // =========================================================================
      // DOMAIN 2: PIKE'S 13 RAPID INTAKE — Strictly isolated from NLG
      // =========================================================================
      if (path === '/api/pikes13/intake' && request.method === 'POST') {
        const body = await request.json();
        if (!body || !body.imageBase64 || !body.itemId) {
          return jsonResponse(
            { success: false, error: 'Missing required Rapid Intake fields (itemId, imageBase64)' },
            400,
            request
          );
        }

        if (env.PIKES13_INTAKE_WEBHOOK_URL) {
          const upstreamRes = await fetch(env.PIKES13_INTAKE_WEBHOOK_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(env.PIKES13_API_KEY ? { Authorization: `Bearer ${env.PIKES13_API_KEY}` } : {}),
            },
            body: JSON.stringify(body),
          });
          const upstreamJson = await upstreamRes.json().catch(() => ({}));
          if (!upstreamRes.ok || upstreamJson.success !== true) {
            return jsonResponse(
              {
                success: false,
                error: upstreamJson.error || `Pike's 13 upstream error (${upstreamRes.status})`,
              },
              502,
              request
            );
          }
          return jsonResponse({ success: true, upstream: upstreamJson }, 200, request);
        }

        // Local/dev acknowledgement when webhook URL is not yet bound
        return jsonResponse(
          {
            success: true,
            mode: 'local-ack',
            itemId: body.itemId,
            receivedAt: new Date().toISOString(),
          },
          200,
          request
        );
      }

      return jsonResponse({ success: false, error: 'Not Found' }, 404, request);
    } catch (err) {
      return jsonResponse(
        { success: false, error: err?.message || 'Internal Server Error' },
        500,
        request
      );
    }
  },
};
