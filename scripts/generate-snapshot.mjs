import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SNAPSHOT_FILE = 'LLAMACAM_SNAPSHOT.txt';
const FOLDER_NAME = process.env.DRIVE_SNAPSHOT_FOLDER_NAME || 'Code_Snapshots';

function buildSnapshotText() {
  const files = execSync('git ls-files', { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((f) => f && f !== SNAPSHOT_FILE);

  const lines = [
    `# LLAMACAM CODEBASE SNAPSHOT`,
    `# Generated: ${new Date().toISOString()}`,
    `# Files: ${files.length}`,
    '',
  ];

  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const stat = fs.statSync(file);
    if (stat.size > 512 * 1024) continue;
    const content = fs.readFileSync(file, 'utf8');
    lines.push(`===== FILE: ${file} =====`);
    lines.push(content);
    lines.push('');
  }

  const outPath = path.resolve(SNAPSHOT_FILE);
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  console.log(`Wrote ${SNAPSHOT_FILE} (${files.length} files)`);
  return outPath;
}

async function getGoogleToken(saJson) {
  const sa = JSON.parse(saJson);
  const now = Math.floor(Date.now() / 1000);
  const b64url = (obj) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');

  const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/drive.file',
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
  const data = await res.json();
  return data.access_token;
}

async function syncToDrive(snapshotPath) {
  const saJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!saJson) {
    console.log('GOOGLE_SERVICE_ACCOUNT_JSON not set; skipping Drive upload.');
    return;
  }

  const token = await getGoogleToken(saJson);
  const qFolder = `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const folderSearch = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qFolder)}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const folderData = await folderSearch.json();
  let folderId = folderData.files?.[0]?.id;

  if (!folderId) {
    const createFolder = await fetch(
      'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: FOLDER_NAME,
          mimeType: 'application/vnd.google-apps.folder',
        }),
      }
    );
    folderId = (await createFolder.json()).id;
  }

  const qFile = `name='${SNAPSHOT_FILE}' and '${folderId}' in parents and trashed=false`;
  const fileSearch = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qFile)}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const existingId = (await fileSearch.json()).files?.[0]?.id;
  const content = fs.readFileSync(snapshotPath, 'utf8');

  if (existingId) {
    const upd = await fetch(
      `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=media&supportsAllDrives=true`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'text/plain; charset=UTF-8',
        },
        body: content,
      }
    );
    if (!upd.ok) throw new Error(`Drive update failed: ${await upd.text()}`);
    console.log(`Updated ${SNAPSHOT_FILE} in Drive folder ${FOLDER_NAME} (${existingId})`);
  } else {
    const boundary = 'llamacam_snapshot_boundary';
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify({ name: SNAPSHOT_FILE, parents: [folderId] }),
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      content,
      `--${boundary}--`,
    ].join('\r\n');

    const crt = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
      }
    );
    if (!crt.ok) throw new Error(`Drive create failed: ${await crt.text()}`);
    console.log(`Created ${SNAPSHOT_FILE} in Drive folder ${FOLDER_NAME}`);
  }
}

const snapshotPath = buildSnapshotText();
await syncToDrive(snapshotPath);
