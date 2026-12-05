import fs from 'node:fs';
import crypto from 'node:crypto';

const SNAPSHOT_FILE = 'LLAMACAM_SNAPSHOT.txt';
const FOLDER_NAME = process.env.DRIVE_SNAPSHOT_FOLDER_NAME || 'Code_Snapshots';

const FILES = [
  'AGENTS.md',
  'public/manifest.json',
  'public/sw.js',
  'public/index.html',
  'wrangler.toml',
  'worker/index.js',
  'worker/google.js',
  '.github/workflows/sync-drive-snapshot.yml'
];

let out = `// ==========================================\n`;
out += `// UNIVERSAL MANIFEST: LlamaCam\n`;
out += `// EXPORT DATE: ${new Date().toISOString()}\n`;
out += `// ==========================================\n\n`;

for (const rel of FILES) {
  if (fs.existsSync(rel)) {
    out += `// --- FILE: ${rel} ---\n`;
    out += fs.readFileSync(rel, 'utf8') + '\n\n';
  }
}
out += `// END OF CODEBASE SECURE LINE\n`;
fs.writeFileSync(SNAPSHOT_FILE, out, 'utf8');
console.log(`Built ${SNAPSHOT_FILE} (${Buffer.byteLength(out, 'utf8')} bytes)`);

async function getGoogleToken(saJson) {
  const sa = JSON.parse(saJson);
  const now = Math.floor(Date.now() / 1000);
  const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  })}`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(unsigned);
  const signature = sign.sign(sa.private_key, 'base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    }),
  });
  if (!res.ok) throw new Error(`OAuth error: ${await res.text()}`);
  return (await res.json()).access_token;
}

const saJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
if (saJson) {
  const token = await getGoogleToken(saJson);
  const qFolder = `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const folderRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qFolder)}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const folderId = (await folderRes.json()).files?.[0]?.id;
  if (!folderId) throw new Error(`Folder ${FOLDER_NAME} not found in Drive`);

  const qFile = `name='${SNAPSHOT_FILE}' and '${folderId}' in parents and trashed=false`;
  const fileRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qFile)}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const fileId = (await fileRes.json()).files?.[0]?.id;
  if (!fileId) throw new Error(`${SNAPSHOT_FILE} not found in ${FOLDER_NAME}`);

  const upd = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&supportsAllDrives=true`,
    {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain; charset=UTF-8' },
      body: out,
    }
  );
  if (!upd.ok) throw new Error(`Drive PATCH failed: ${await upd.text()}`);
  const meta = await upd.json();
  console.log(`Updated ${SNAPSHOT_FILE} in Drive (${meta.id})`);
}
