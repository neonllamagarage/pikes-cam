/**
 * Google Service Account JWT + Sheets & Drive Resumable Upload helpers.
 * Uses Web Crypto API (RS256) natively on Cloudflare Workers.
 */

function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToArrayBuffer(pem) {
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export async function getGoogleAccessToken(env, scopes) {
  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON secret is not configured');
  }
  const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: scopes.join(' '),
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
    })
  );

  const unsignedJwt = `${header}.${claim}`;
  const keyData = pemToArrayBuffer(sa.private_key);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyData,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(unsignedJwt)
  );
  const assertion = `${unsignedJwt}.${base64UrlEncode(signature)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google OAuth token error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return data.access_token;
}

export async function getUserDriveAccessToken(env) {
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN) {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: env.GOOGLE_REFRESH_TOKEN,
        grant_type: 'refresh_token',
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google OAuth refresh error (${res.status}): ${errText}`);
    }
    const data = await res.json();
    return data.access_token;
  }
  return getGoogleAccessToken(env, ['https://www.googleapis.com/auth/drive']);
}

export async function fetchDropsSheet(env) {
  const sheetId = env.DROPS_SHEET_ID || '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';
  const range = env.DROPS_SHEET_RANGE || 'Drops!A1:Z500';
  const token = await getGoogleAccessToken(env, [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
  ]);

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Sheets API error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const rows = data.values || [];
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => String(h || '').trim());
  const drops = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length === 0 || row.every((c) => !String(c || '').trim())) continue;

    const record = {};
    headers.forEach((h, idx) => {
      record[h] = row[idx] !== undefined ? String(row[idx]).trim() : '';
    });

    const dropId =
      record.Drop_ID ||
      record.drop_id ||
      record.DropID ||
      record.ID ||
      record.id ||
      record.SKU ||
      `DROP_${i}`;
    const fallbackTitle = [record.Theme, record.Model, record.Color]
      .filter((v) => v && v !== 'TBD')
      .join(' · ');
    const title = record.Title || record.title || record.Name || record.name || fallbackTitle || dropId;
    const looseRaw =
      record.loose_inventory ||
      record.LooseInventory ||
      record.Loose ||
      record.loose ||
      '0';
    const looseCount = parseInt(looseRaw, 10);
    const hasLooseInventory = !Number.isNaN(looseCount) ? looseCount > 0 : /^true|yes|y$/i.test(looseRaw);

    const status = record.Status || record.status || 'active';
    const statusLower = status.toLowerCase();
    if (
      statusLower === 'idea' ||
      statusLower === 'dev' ||
      statusLower === 'draft' ||
      statusLower === 'template' ||
      dropId.toUpperCase().startsWith('TPL-')
    ) {
      continue;
    }

    drops.push({
      dropId,
      title,
      status,
      heroImage: record.Hero_Image || record.hero_image || '',
      looseInventory: Number.isNaN(looseCount) ? (hasLooseInventory ? 1 : 0) : looseCount,
      hasLooseInventory,
      raw: record,
    });
  }

  return drops;
}

async function findOrCreateDriveFolder(token, folderName) {
  const q = `name='${folderName.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const searchRes = await fetch(searchUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (searchRes.ok) {
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      return searchData.files[0].id;
    }
  }

  const createRes = await fetch(
    'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: folderName,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    }
  );
  if (!createRes.ok) {
    const errText = await createRes.text();
    throw new Error(`Drive folder create error (${createRes.status}): ${errText}`);
  }
  const created = await createRes.json();
  return created.id;
}

export async function initiateDriveResumableUpload(env, { fileName, mimeType, fileSize, origin }) {
  if (!fileName || !fileName.startsWith('RAW_VID_')) {
    throw new Error('Raw video filenames must start with RAW_VID_');
  }

  const token = await getGoogleAccessToken(env, ['https://www.googleapis.com/auth/drive.file']);
  const folderName = env.DRIVE_RAW_FOLDER_NAME || 'RAW_VIDEOS';
  const folderId = await findOrCreateDriveFolder(token, folderName);

  const metadata = {
    name: fileName,
    parents: [folderId],
  };

  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': mimeType || 'video/mp4',
  };
  if (fileSize) {
    headers['X-Upload-Content-Length'] = String(fileSize);
  }
  if (origin) {
    headers['Origin'] = origin;
  }

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true',
    {
      method: 'POST',
      headers,
      body: JSON.stringify(metadata),
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Drive resumable init error (${res.status}): ${errText}`);
  }

  const uploadUrl = res.headers.get('Location');
  if (!uploadUrl) {
    throw new Error('Google Drive did not return a resumable upload Location header');
  }

  return { uploadUrl, folderId, fileName };
}
