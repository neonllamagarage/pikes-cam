import {
  enqueueRapidIntake,
  getQueuedRapidIntake,
  deleteQueuedRapidIntake,
  downscaleJpeg,
} from './idb.js';

const STUDIO_PIN_DEFAULT = '9514';
const API_BASE =
  localStorage.getItem('llamacam_api_base') ||
  (location.hostname === 'localhost' || location.hostname === '127.0.0.1'
    ? ''
    : 'https://llamacam-api.neonllamagarage.workers.dev');

const LS_PIN_KEY = 'llamacam_pin';
const LS_ACTIVE_CONTEXT = 'llamacam_active_context';
const LS_SKIP_FOREVER = 'llamacam_skip_forever';

const sessionSkips = new Set();
let drops = [];
let activeDropId = '';
let pendingCapture = null;

// ============================================================================
// Service Worker & Network Status
// ============================================================================
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

function updateNetStatus() {
  const el = document.getElementById('netStatus');
  if (navigator.onLine) {
    el.textContent = 'Online';
    el.classList.add('online');
    flushRapidQueue();
  } else {
    el.textContent = 'Offline';
    el.classList.remove('online');
  }
}
window.addEventListener('online', updateNetStatus);
window.addEventListener('offline', updateNetStatus);

// ============================================================================
// 4-Digit Studio PIN Gate
// ============================================================================
let pinBuffer = '';
const pinDots = document.querySelectorAll('#pinDots .pin-dot');
const pinError = document.getElementById('pinError');

function renderPinDots() {
  pinDots.forEach((dot, idx) => {
    dot.classList.toggle('filled', idx < pinBuffer.length);
  });
}

async function submitPin(pin) {
  let valid = pin === STUDIO_PIN_DEFAULT;
  if (navigator.onLine && API_BASE) {
    try {
      const res = await fetch(`${API_BASE}/api/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
      });
      const data = await res.json();
      valid = data.success === true;
    } catch {
      // Fallback to local PIN check if Worker unreachable
    }
  }

  if (valid) {
    localStorage.setItem(LS_PIN_KEY, pin);
    document.getElementById('pinGate').classList.add('hidden');
    document.getElementById('appShell').classList.remove('hidden');
    initApp();
  } else {
    pinError.textContent = 'Invalid Studio PIN';
    pinBuffer = '';
    renderPinDots();
  }
}

document.getElementById('pinPad').addEventListener('click', (e) => {
  const btn = e.target.closest('.pin-btn');
  if (!btn) return;
  const key = btn.dataset.key;
  pinError.textContent = '';

  if (key === 'clear') {
    pinBuffer = '';
  } else if (key === 'back') {
    pinBuffer = pinBuffer.slice(0, -1);
  } else if (pinBuffer.length < 4) {
    pinBuffer += key;
  }
  renderPinDots();

  if (pinBuffer.length === 4) {
    submitPin(pinBuffer);
  }
});

if (localStorage.getItem(LS_PIN_KEY) === STUDIO_PIN_DEFAULT) {
  document.getElementById('pinGate').classList.add('hidden');
  document.getElementById('appShell').classList.remove('hidden');
  initApp();
}

// ============================================================================
// Tabs
// ============================================================================
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const target = btn.dataset.tab;
    ['nlg', 'rapid', 'verify'].forEach((t) => {
      document.getElementById(`tab-${t}`).classList.toggle('hidden', t !== target);
    });
  });
});

// ============================================================================
// NLG Media Studio (Strictly isolated from Pike's 13)
// ============================================================================
const NLG_SLOTS = [
  { id: 'hero_front', label: 'Hero Front Photo', type: 'photo', deterministic: true },
  { id: 'detail_1', label: 'Detail Shot', type: 'photo', deterministic: true },
  { id: 'loose_shot', label: 'Loose Inventory Shot', type: 'photo', deterministic: true, requiresLoose: true },
  { id: 'finished_reel', label: 'Finished Video / Reel', type: 'video', deterministic: true },
  { id: 'raw_broll', label: 'Raw B-Roll (Google Drive)', type: 'raw_video', deterministic: false },
];

function getSkipForeverSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem(LS_SKIP_FOREVER) || '[]'));
  } catch {
    return new Set();
  }
}

function addSkipForever(key) {
  const set = getSkipForeverSet();
  set.add(key);
  localStorage.setItem(LS_SKIP_FOREVER, JSON.stringify([...set]));
}

function saveActiveContext(dropId, slotId) {
  localStorage.setItem(
    LS_ACTIVE_CONTEXT,
    JSON.stringify({ dropId, slotId, savedAt: Date.now() })
  );
}

function restoreActiveContext() {
  try {
    const raw = localStorage.getItem(LS_ACTIVE_CONTEXT);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function loadDrops() {
  const select = document.getElementById('dropSelect');
  try {
    const pin = localStorage.getItem(LS_PIN_KEY) || STUDIO_PIN_DEFAULT;
    const res = await fetch(`${API_BASE}/api/nlg/drops`, {
      headers: { 'X-Studio-Pin': pin },
    });
    const data = await res.json();
    if (data.success && Array.isArray(data.drops)) {
      drops = data.drops;
    }
  } catch {
    // Offline/dev fallback
    drops = [
      { dropId: 'DROP_DEMO_01', title: 'Demo Drop (Loose = 0)', hasLooseInventory: false, looseInventory: 0 },
      { dropId: 'DROP_DEMO_02', title: 'Demo Drop (Loose = 3)', hasLooseInventory: true, looseInventory: 3 },
    ];
  }

  select.innerHTML = drops
    .map((d) => `<option value="${d.dropId}">${d.title} (${d.dropId})</option>`)
    .join('');

  const restored = restoreActiveContext();
  if (restored && drops.some((d) => d.dropId === restored.dropId)) {
    activeDropId = restored.dropId;
    select.value = activeDropId;
  } else if (drops.length > 0) {
    activeDropId = drops[0].dropId;
  }

  renderNlgSlots();
}

document.getElementById('dropSelect').addEventListener('change', (e) => {
  activeDropId = e.target.value;
  saveActiveContext(activeDropId, '');
  renderNlgSlots();
});

function renderNlgSlots() {
  const drop = drops.find((d) => d.dropId === activeDropId);
  const metaEl = document.getElementById('dropMeta');
  const container = document.getElementById('nlgSlotsContainer');

  if (!drop) {
    metaEl.textContent = 'No drops available.';
    document.getElementById('dropHeroWrap').classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  const heroWrap = document.getElementById('dropHeroWrap');
  const heroImg = document.getElementById('dropHeroImg');
  if (drop.heroImage) {
    heroImg.src = drop.heroImage;
    heroWrap.classList.remove('hidden');
  } else {
    heroWrap.classList.add('hidden');
  }

  metaEl.textContent = `Status: ${drop.status} · Loose Inventory: ${drop.looseInventory} ${drop.hasLooseInventory ? '(Loose shot enabled)' : '(Loose shot suppressed)'}`;

  const skipForever = getSkipForeverSet();
  container.innerHTML = '';

  NLG_SLOTS.forEach((slot) => {
    // Smart media gating: suppress loose shots when no loose inventory
    if (slot.requiresLoose && !drop.hasLooseInventory) return;

    const skipKey = `${drop.dropId}:${slot.id}`;
    if (sessionSkips.has(skipKey) || skipForever.has(skipKey)) return;

    const card = document.createElement('div');
    card.className = 'card';

    const title = document.createElement('div');
    title.className = 'card-title';
    title.innerHTML = `${slot.label} <span class="slot-badge">${slot.type}</span>`;
    card.appendChild(title);

    const btnRow = document.createElement('div');
    btnRow.className = 'btn-row';

    if (slot.type === 'photo') {
      const camBtn = document.createElement('button');
      camBtn.className = 'btn btn-primary';
      camBtn.textContent = 'Capture Photo';
      camBtn.onclick = () => launchNlgInput('nlgPhotoInput', drop.dropId, slot);
      btnRow.appendChild(camBtn);
    } else {
      const camBtn = document.createElement('button');
      camBtn.className = 'btn btn-primary';
      camBtn.textContent = 'Record Video';
      camBtn.onclick = () => launchNlgInput('nlgVideoCamInput', drop.dropId, slot);
      btnRow.appendChild(camBtn);

      const galBtn = document.createElement('button');
      galBtn.className = 'btn';
      galBtn.textContent = 'Gallery Pick';
      galBtn.onclick = () => launchNlgInput('nlgVideoGalleryInput', drop.dropId, slot);
      btnRow.appendChild(galBtn);
    }

    const skipNowBtn = document.createElement('button');
    skipNowBtn.className = 'btn btn-ghost';
    skipNowBtn.textContent = 'Skip for now';
    skipNowBtn.onclick = () => {
      sessionSkips.add(skipKey);
      renderNlgSlots();
    };
    btnRow.appendChild(skipNowBtn);

    const skipForeverBtn = document.createElement('button');
    skipForeverBtn.className = 'btn btn-ghost';
    skipForeverBtn.textContent = 'Skip forever';
    skipForeverBtn.onclick = () => {
      addSkipForever(skipKey);
      renderNlgSlots();
    };
    btnRow.appendChild(skipForeverBtn);

    card.appendChild(btnRow);
    container.appendChild(card);
  });
}

function launchNlgInput(inputId, dropId, slot) {
  // Persist active drop/slot BEFORE launching camera so Android RAM kills do not lose context
  saveActiveContext(dropId, slot.id);
  pendingCapture = { dropId, slot };
  const input = document.getElementById(inputId);
  input.value = '';
  input.click();
}

async function handleNlgFileSelected(file) {
  if (!file || !pendingCapture) return;
  const { dropId, slot } = pendingCapture;
  const pin = localStorage.getItem(LS_PIN_KEY) || STUDIO_PIN_DEFAULT;

  if (slot.type === 'raw_video') {
    const fileName = `RAW_VID_${dropId}_${Date.now()}.mp4`;
    const initRes = await fetch(`${API_BASE}/api/nlg/drive/resumable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Studio-Pin': pin },
      body: JSON.stringify({
        fileName,
        mimeType: file.type || 'video/mp4',
        fileSize: file.size,
      }),
    });
    const session = await initRes.json();
    if (!session.success || !session.uploadUrl) {
      alert(`Drive session error: ${session.error || 'Unknown'}`);
      return;
    }
    const putRes = await fetch(session.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'video/mp4' },
      body: file,
    });
    if (putRes.ok) {
      alert(`Uploaded raw B-roll to Google Drive: ${fileName}`);
    } else {
      alert(`Drive upload failed (${putRes.status})`);
    }
    return;
  }

  // Deterministic overwrite key for single-slot NLG media in R2
  const ext = slot.type === 'video' ? 'mp4' : 'jpg';
  const key = `drops/${dropId}/${slot.id}.${ext}`;
  const res = await fetch(`${API_BASE}/api/nlg/r2/upload?key=${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': file.type || (ext === 'mp4' ? 'video/mp4' : 'image/jpeg'),
      'X-Studio-Pin': pin,
    },
    body: file,
  });
  const data = await res.json();
  if (data.success) {
    alert(`Saved to R2: ${key}`);
  } else {
    alert(`R2 upload failed: ${data.error || 'Unknown'}`);
  }
}

['nlgPhotoInput', 'nlgVideoCamInput', 'nlgVideoGalleryInput'].forEach((id) => {
  document.getElementById(id).addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handleNlgFileSelected(file);
  });
});

// ============================================================================
// Pike's 13 Rapid Intake (Offline-Resilient IndexedDB Queue)
// ============================================================================
document.getElementById('rapidCaptureBtn').addEventListener('click', () => {
  const itemId = document.getElementById('rapidItemId').value.trim();
  if (!itemId) {
    alert('Enter an Item / SKU / Member ID first.');
    return;
  }
  const input = document.getElementById('rapidCameraInput');
  input.value = '';
  input.click();
});

document.getElementById('rapidCameraInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;

  const itemId = document.getElementById('rapidItemId').value.trim();
  const note = document.getElementById('rapidNote').value.trim();
  const scaled = await downscaleJpeg(file, 1600, 0.82);

  await enqueueRapidIntake({
    itemId,
    note,
    imageBase64: scaled.base64,
    width: scaled.width,
    height: scaled.height,
  });

  await renderRapidQueue();
  if (navigator.onLine) {
    await flushRapidQueue();
  }
});

document.getElementById('rapidFlushBtn').addEventListener('click', flushRapidQueue);

async function renderRapidQueue() {
  const items = await getQueuedRapidIntake();
  document.getElementById('queueCount').textContent = String(items.length);
  const list = document.getElementById('queueList');
  if (items.length === 0) {
    list.textContent = 'Queue is empty.';
    return;
  }
  list.innerHTML = items
    .map(
      (it) =>
        `<div class="queue-item"><span>${it.itemId} (${it.width}x${it.height})</span><span>Queued</span></div>`
    )
    .join('');
}

async function flushRapidQueue() {
  if (!navigator.onLine) return;
  const items = await getQueuedRapidIntake();
  const pin = localStorage.getItem(LS_PIN_KEY) || STUDIO_PIN_DEFAULT;

  for (const item of items) {
    try {
      const res = await fetch(`${API_BASE}/api/pikes13/intake`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Studio-Pin': pin,
        },
        body: JSON.stringify(item),
      });
      // Require parsed JSON with success === true before deleting queued item
      const parsed = await res.json();
      if (parsed && parsed.success === true) {
        await deleteQueuedRapidIntake(item.id);
      }
    } catch {
      // Keep item in IndexedDB on network or parse failure
    }
  }
  await renderRapidQueue();
}

// ============================================================================
// Verification Tab (Phase 2 Scaffold)
// ============================================================================
document.getElementById('verifyR2Btn').addEventListener('click', async () => {
  const out = document.getElementById('verifyOutput');
  const pin = localStorage.getItem(LS_PIN_KEY) || STUDIO_PIN_DEFAULT;
  const prefix = activeDropId ? `drops/${activeDropId}/` : '';
  out.textContent = 'Listing live R2 prefix...';
  try {
    const res = await fetch(`${API_BASE}/api/nlg/r2/list?prefix=${encodeURIComponent(prefix)}`, {
      headers: { 'X-Studio-Pin': pin },
    });
    const data = await res.json();
    out.textContent = JSON.stringify(data, null, 2);
  } catch (err) {
    out.textContent = `Error: ${err.message}`;
  }
});

function initApp() {
  updateNetStatus();
  loadDrops();
  renderRapidQueue();
}
