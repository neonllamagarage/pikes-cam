import { getGoogleAccessToken, getUserDriveAccessToken } from './google.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Studio-Pin'
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS }
  });
}

async function fetchDropsSheet(env, token) {
  const sheetId = env.NLG_SHEET_ID || env.DROPS_SHEET_ID || '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Drops!A1:AZ200`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json();
  const rows = data.values || [];
  if (rows.length < 2) return { headers: [], items: [] };
  const headers = rows[0];
  const idx = (name) => headers.indexOf(name);

  const items = rows.slice(1).map((r, i) => {
    let prog = {}, completedSteps = [], mediaCache = [];
    try { prog = JSON.parse(r[idx('Unit_Progress_JSON')] || '{}'); } catch {}
    try { completedSteps = JSON.parse(r[idx('Completed_Steps_JSON')] || '[]'); } catch {}
    try { mediaCache = JSON.parse(r[idx('R2_Media_Cache')] || '[]'); } catch {}

    const completedTags = new Set();
    mediaCache.forEach((u) => {
      const m = String(u).match(/(IMG_[A-Z0-9_]+|RAW_VID_[A-Z0-9_]+|PRE_DECAL_[A-Z0-9_]+)/);
      if (m) completedTags.add(m[1]);
    });
    completedSteps.forEach((s) => {
      if (String(s).startsWith('MEDIA_DONE_')) completedTags.add(s.replace('MEDIA_DONE_', ''));
    });
    const skippedTags = completedSteps
      .filter((s) => String(s).startsWith('MEDIA_SKIP_'))
      .map((s) => s.replace('MEDIA_SKIP_', ''));

    const dropId = r[idx('Drop_ID')] || '';
    const status = r[idx('Status')] || '';

    return {
      rowNum: i + 2,
      dropId,
      theme: r[idx('Theme')] || '',
      model: r[idx('Model')] || '',
      status,
      mode: r[idx('Mode')] || r[26] || 'Full Custom',
      launchDate: r[idx('Launch_Date')] || '',
      plannedTotal: Number(r[idx('Planned_Total')] || 0),
      plannedChase: Number(r[idx('Planned_Chase')] || 0),
      fleetAssembled: Number(prog.fleetAssembled || 0),
      fleetPackaged: Number(prog.fleetPackaged || 0),
      chaseAssembled: Number(prog.chaseAssembled || 0),
      chasePackaged: Number(prog.chasePackaged || 0),
      cardsPrinted: Number(prog.cardsPrinted || 0),
      cardProofed: Boolean(prog.cardProofed),
      packagePrinted: Boolean(prog.packagePrinted),
      donorCarsOnHand: Number(prog.donorCarsOnHand || 0),
      heroUrl: r[idx('Hero_Image')] || '',
      driveFolderId: r[idx('Drive_Folder_ID')] || '',
      completedTags: [...completedTags],
      skippedTags,
      rawCompletedSteps: completedSteps
    };
  }).filter((d) => {
    if (!d.dropId) return false;
    const st = d.status.toLowerCase();
    if (['sold out', 'archived', 'idea', 'dev', 'draft', 'template'].includes(st)) return false;
    if (d.dropId.toUpperCase().startsWith('TPL-')) return false;
    return true;
  });

  // Urgency Sort: Active/nearest Launch Date first, then highest completion ratio
  items.sort((a, b) => {
    const aTime = a.launchDate ? new Date(a.launchDate).getTime() : Infinity;
    const bTime = b.launchDate ? new Date(b.launchDate).getTime() : Infinity;
    if (aTime !== bTime) return aTime - bTime;
    const aPct = a.plannedTotal ? a.fleetPackaged / a.plannedTotal : 0;
    const bPct = b.plannedTotal ? b.fleetPackaged / b.plannedTotal : 0;
    return bPct - aPct;
  });

  return { headers, items };
}

function colLetter(n) {
  let s = '';
  for (let x = n + 1; x > 0; x = Math.floor((x - 1) / 26)) {
    s = String.fromCharCode(((x - 1) % 26) + 65) + s;
  }
  return s;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.headers.get('X-Studio-Pin') !== (env.STUDIO_PIN || '9514')) {
      return json({ error: 'Invalid PIN' }, 401);
    }

    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/ping') return json({ ok: true });

      const token = await getGoogleAccessToken(env, [
        'https://www.googleapis.com/auth/spreadsheets',
        'https://www.googleapis.com/auth/drive'
      ]);

      // 1. GET /api/drops
      if (url.pathname === '/api/drops' && request.method === 'GET') {
        const { items } = await fetchDropsSheet(env, token);
        return json({ drops: items });
      }

      // 2. POST /api/r2/presign (Returns direct Worker PUT URL using existing NLG_MEDIA_BUCKET binding)
      if (url.pathname === '/api/r2/presign' && request.method === 'POST') {
        const { dropId, slotKey } = await request.json();
        const key = `drops/${dropId}/${slotKey}.jpg`;
        const base = env.R2_PUBLIC_BASE_URL || 'https://media.neonllamagarage.com';
        return json({
          uploadUrl: `${url.origin}/api/r2/upload?key=${encodeURIComponent(key)}`,
          publicUrl: `${base}/${key}`
        });
      }

      // 2b. PUT /api/r2/upload (Deterministic Overwrite Key — NO Auto-Expire)
      if (url.pathname === '/api/r2/upload' && request.method === 'PUT') {
        const key = url.searchParams.get('key');
        if (!key || key.includes('..')) return json({ error: 'Invalid key' }, 400);
        await env.NLG_MEDIA_BUCKET.put(key, request.body, {
          httpMetadata: { contentType: request.headers.get('Content-Type') || 'image/jpeg' }
        });
        return json({ ok: true, key });
      }

      // 3. POST /api/drops/sync-media (Stores Google Drive lh3 thumbnail URL or R2 fallback URL in R2_Media_Cache & Hero_Image)
      if (url.pathname === '/api/drops/sync-media' && request.method === 'POST') {
        const { dropId, slotKey, driveFileId, r2Key } = await request.json();
        const { headers, items } = await fetchDropsSheet(env, token);
        const drop = items.find((d) => d.dropId === dropId);
        const sheetId = env.NLG_SHEET_ID || env.DROPS_SHEET_ID || '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';

        if (drop && (driveFileId || r2Key)) {
          const base = env.R2_PUBLIC_BASE_URL || 'https://media.neonllamagarage.com';
          const thumbUrl = driveFileId
            ? `https://lh3.googleusercontent.com/d/${driveFileId}=w2000`
            : `${base}/${r2Key}`;
          const cacheIdx = headers.indexOf('R2_Media_Cache');
          const heroIdx = headers.indexOf('Hero_Image');
          const stepsIdx = headers.indexOf('Completed_Steps_JSON');

          // Mark slot done in Completed_Steps_JSON
          if (stepsIdx > -1) {
            const nextSteps = Array.from(new Set([...drop.rawCompletedSteps, `MEDIA_DONE_${slotKey}`]));
            const sRange = `Drops!${colLetter(stepsIdx)}${drop.rowNum}`;
            await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${sRange}?valueInputOption=RAW`, {
              method: 'PUT',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ values: [[JSON.stringify(nextSteps)]] })
            });
          }

          // Update R2_Media_Cache with working lh3 thumbnail URL
          if (cacheIdx > -1) {
            const existingRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Drops!${colLetter(cacheIdx)}${drop.rowNum}`, {
              headers: { Authorization: `Bearer ${token}` }
            });
            const existingData = await existingRes.json();
            let urls = [];
            try { urls = JSON.parse(existingData.values?.[0]?.[0] || '[]'); } catch {}
            if (!urls.includes(thumbUrl)) urls.push(thumbUrl);
            const cRange = `Drops!${colLetter(cacheIdx)}${drop.rowNum}`;
            await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${cRange}?valueInputOption=RAW`, {
              method: 'PUT',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ values: [[JSON.stringify(urls)]] })
            });
          }

          // Update Hero_Image if empty or primary hero slot
          if (heroIdx > -1 && (!drop.heroUrl || slotKey === 'IMG_LOOSE' || slotKey === 'IMG_PKG_F')) {
            const hRange = `Drops!${colLetter(heroIdx)}${drop.rowNum}`;
            await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${hRange}?valueInputOption=RAW`, {
              method: 'PUT',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ values: [[thumbUrl]] })
            });
          }
        }
        return json({ ok: true });
      }

      // 4. POST /api/drive/resumable-init (Direct Paid Google Drive Video/Photo Upload)
      if (url.pathname === '/api/drive/resumable-init' && request.method === 'POST') {
        const driveToken = await getUserDriveAccessToken(env);
        const { dropId, folderId, fileName, mimeType, origin } = await request.json();
        let parentId = folderId;
        if (!parentId && dropId) {
          const { headers, items } = await fetchDropsSheet(env, token);
          const drop = items.find((d) => d.dropId === dropId);
          if (drop) {
            parentId = drop.driveFolderId;
            if (!parentId) {
              const masterId = env.MASTER_DRIVE_FOLDER_ID || '15msgKuAWbKa6DeXMF8zqJRdP0FAnc6J0';
              const fRes = await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
                method: 'POST',
                headers: { Authorization: `Bearer ${driveToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  name: `${drop.dropId} - ${drop.theme || drop.model || 'Batch'}`,
                  mimeType: 'application/vnd.google-apps.folder',
                  parents: [masterId]
                })
              });
              const fData = await fRes.json();
              if (fData.id) {
                parentId = fData.id;
                const folderColIdx = headers.indexOf('Drive_Folder_ID');
                const sheetId = env.NLG_SHEET_ID || env.DROPS_SHEET_ID || '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';
                if (folderColIdx > -1) {
                  const fRange = `Drops!${colLetter(folderColIdx)}${drop.rowNum}`;
                  await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${fRange}?valueInputOption=RAW`, {
                    method: 'PUT',
                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ values: [[parentId]] })
                  });
                }
              }
            }
          }
        }
        parentId = parentId || env.MASTER_DRIVE_FOLDER_ID || '15msgKuAWbKa6DeXMF8zqJRdP0FAnc6J0';
        const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${driveToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': mimeType || 'video/mp4',
            Origin: origin
          },
          body: JSON.stringify({ name: fileName, parents: [parentId] })
        });
        const sessionUri = initRes.headers.get('Location');
        if (!sessionUri) {
          const errText = await initRes.text();
          throw new Error(`Drive resumable init failed (${initRes.status}): ${errText}`);
        }
        return json({ sessionUri });
      }

      // 5. POST /api/drops/mark-video & /api/drops/skip-forever
      if ((url.pathname === '/api/drops/mark-video' || url.pathname === '/api/drops/skip-forever') && request.method === 'POST') {
        const { dropId, slotKey } = await request.json();
        const prefix = url.pathname.endsWith('skip-forever') ? 'MEDIA_SKIP_' : 'MEDIA_DONE_';
        const { headers, items } = await fetchDropsSheet(env, token);
        const drop = items.find((d) => d.dropId === dropId);
        const colIdx = headers.indexOf('Completed_Steps_JSON');
        const sheetId = env.NLG_SHEET_ID || env.DROPS_SHEET_ID || '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';
        if (drop && colIdx > -1) {
          const next = Array.from(new Set([...drop.rawCompletedSteps, `${prefix}${slotKey}`]));
          const range = `Drops!${colLetter(colIdx)}${drop.rowNum}`;
          await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}?valueInputOption=RAW`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ values: [[JSON.stringify(next)]] })
          });
        }
        return json({ ok: true });
      }

      // 5b. POST /api/drops/mark-packaged (Updates Unit_Progress_JSON.fleetPackaged)
      if (url.pathname === '/api/drops/mark-packaged' && request.method === 'POST') {
        const { dropId } = await request.json();
        const { headers, items } = await fetchDropsSheet(env, token);
        const drop = items.find((d) => d.dropId === dropId);
        const colIdx = headers.indexOf('Unit_Progress_JSON');
        const sheetId = env.NLG_SHEET_ID || env.DROPS_SHEET_ID || '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';
        if (drop && colIdx > -1) {
          const nextProg = {
            fleetAssembled: drop.fleetAssembled,
            fleetPackaged: Math.max(1, drop.fleetPackaged, drop.plannedTotal || 1),
            chaseAssembled: drop.chaseAssembled,
            chasePackaged: drop.chasePackaged
          };
          const range = `Drops!${colLetter(colIdx)}${drop.rowNum}`;
          await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}?valueInputOption=RAW`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ values: [[JSON.stringify(nextProg)]] })
          });
        }
        return json({ ok: true });
      }

      // 6. POST /api/drops/create (Pre-Decal or Package Only Batch + Drive Folder + Sheets SSoT)
      if (url.pathname === '/api/drops/create' && request.method === 'POST') {
        const driveToken = await getUserDriveAccessToken(env);
        const { mode = 'Pre-Decal', theme, model, color, donorCarsOnHand } = await request.json();
        const isPackageOnly = mode === 'Package Only';
        const status = isPackageOnly ? 'WIP' : 'Idea';
        const resolvedMode = isPackageOnly ? 'Package Only' : 'Pre-Decal';
        const donorCount = Number(donorCarsOnHand || 0);

        const parentId = env.MASTER_DRIVE_FOLDER_ID || '15msgKuAWbKa6DeXMF8zqJRdP0FAnc6J0';
        const folderRes = await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
          method: 'POST',
          headers: { Authorization: `Bearer ${driveToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: `${theme} - ${model}`,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [parentId]
          })
        });
        const folder = await folderRes.json();
        const dropId = `D-${String(Date.now()).slice(-4)}`;

        const sheetId = env.NLG_SHEET_ID || env.DROPS_SHEET_ID || '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';
        const headerRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Drops!A1:AZ1`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const headerData = await headerRes.json();
        const headers = (headerData.values && headerData.values[0]) || [];

        const newRow = new Array(Math.max(headers.length, 27)).fill('');
        const setCol = (name, val) => {
          const idx = headers.indexOf(name);
          if (idx >= 0) newRow[idx] = val;
        };
        setCol('Drop_ID', dropId);
        setCol('Theme', theme || '');
        setCol('Model', model || '');
        setCol('Status', status);
        setCol('Mode', resolvedMode);
        setCol('Drive_Folder_ID', folder.id || '');
        if (isPackageOnly) {
          setCol('Unit_Progress_JSON', JSON.stringify({
            cardsPrinted: 0,
            cardsListed: 0,
            cardsSold: 0,
            donorCarsOnHand: donorCount,
            fleetPackaged: 0,
            packagedListed: 0,
            packagedSold: 0
          }));
        }

        await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Drops!A1:append?valueInputOption=USER_ENTERED`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ values: [newRow] })
        });

        return json({
          drop: {
            dropId,
            theme,
            model,
            color,
            status,
            mode: resolvedMode,
            driveFolderId: folder.id,
            donorCarsOnHand: donorCount,
            fleetPackaged: 0,
            completedTags: [],
            skippedTags: []
          }
        });
      }

      // 7. POST /api/admin/migrate-r2-to-drive (One-time R2 -> Google Drive migration)
      if (url.pathname === '/api/admin/migrate-r2-to-drive' && request.method === 'POST') {
        const driveToken = await getUserDriveAccessToken(env);
        const { dropIds } = await request.json();
        const { headers, items } = await fetchDropsSheet(env, token);
        const sheetId = env.NLG_SHEET_ID || env.DROPS_SHEET_ID || '17uIYU45rCi-fhNnV9AG4gLvXzpXcoJHL0EHq6mvULHQ';
        const cacheIdx = headers.indexOf('R2_Media_Cache');
        const heroIdx = headers.indexOf('Hero_Image');
        const results = [];

        for (const dropId of dropIds || []) {
          const drop = items.find((d) => d.dropId === dropId);
          if (!drop) {
            results.push({ dropId, error: 'Drop not found in sheet' });
            continue;
          }
          const listed = await env.NLG_MEDIA_BUCKET.list({ prefix: `drops/${dropId}/` });
          const migratedUrls = [];
          const parentId = drop.driveFolderId || env.MASTER_DRIVE_FOLDER_ID || '15msgKuAWbKa6DeXMF8zqJRdP0FAnc6J0';

          for (const obj of listed.objects) {
            const r2Obj = await env.NLG_MEDIA_BUCKET.get(obj.key);
            if (!r2Obj) continue;
            const fileNamePart = obj.key.split('/').pop() || 'IMG.jpg';
            const slotKey = fileNamePart.replace(/\.[^.]+$/, '');
            const driveFileName = `[${slotKey}]_${dropId}.jpg`;
            const contentType = r2Obj.httpMetadata?.contentType || 'image/jpeg';

            const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${driveToken}`,
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Type': contentType
              },
              body: JSON.stringify({ name: driveFileName, parents: [parentId] })
            });
            const sessionUri = initRes.headers.get('Location');
            if (!sessionUri) continue;

            const putRes = await fetch(sessionUri, {
              method: 'PUT',
              headers: { 'Content-Type': contentType },
              body: await r2Obj.arrayBuffer()
            });
            if (!putRes.ok) continue;
            const uploaded = await putRes.json();
            const thumbUrl = `https://lh3.googleusercontent.com/d/${uploaded.id}=w2000`;
            migratedUrls.push({ key: obj.key, driveFileName, fileId: uploaded.id, thumbUrl });
          }

          if (migratedUrls.length > 0) {
            const newThumbUrls = migratedUrls.map((m) => m.thumbUrl);
            if (cacheIdx > -1) {
              const cRange = `Drops!${colLetter(cacheIdx)}${drop.rowNum}`;
              await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${cRange}?valueInputOption=RAW`, {
                method: 'PUT',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ values: [[JSON.stringify(newThumbUrls)]] })
              });
            }
            if (heroIdx > -1 && (!drop.heroUrl || drop.heroUrl.includes('media.neonllamagarage.com'))) {
              const hRange = `Drops!${colLetter(heroIdx)}${drop.rowNum}`;
              await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${hRange}?valueInputOption=RAW`, {
                method: 'PUT',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ values: [[newThumbUrls[0]]] })
              });
            }
          }
          results.push({ dropId, count: migratedUrls.length, migrated: migratedUrls });
        }
        return json({ ok: true, results });
      }

      return json({ error: 'Not found' }, 404);
    } catch (err) {
      return json({ error: err.message }, 500);
    }
  }
};
