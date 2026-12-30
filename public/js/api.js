export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatINR(paise) {
  const num = Number(paise || 0) / 100;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: num % 1 === 0 ? 0 : 2,
  }).format(num);
}

export function formatDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatCountdown(ms) {
  const clamped = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function statusBadge(status) {
  const s = String(status || '').toLowerCase();
  const map = {
    confirmed: ['badge-ok', 'Confirmed'],
    captured: ['badge-ok', 'Captured'],
    active: ['badge-ok', 'Active Pass'],
    valid: ['badge-ok', 'Valid'],
    used: ['badge-info', 'Checked In'],
    held: ['badge-warn', 'On Hold'],
    created: ['badge-muted', 'Order Created'],
    refund_pending: ['badge-danger', 'Refund Pending'],
    refunded: ['badge-info', 'Refunded'],
    expired_refunded: ['badge-info', 'Expired • Refunded'],
    expired: ['badge-muted', 'Expired'],
    cancelled: ['badge-muted', 'Cancelled'],
    failed: ['badge-danger', 'Failed'],
    amount_mismatch: ['badge-danger', 'Amount Mismatch'],
    duplicate_captured: ['badge-danger', 'Duplicate Charge'],
    revoked: ['badge-danger', 'Revoked'],
    already_used: ['badge-danger', 'Already Used'],
    invalid_signature: ['badge-danger', 'Tampered QR'],
    malformed_token: ['badge-warn', 'Invalid QR'],
    not_found: ['badge-warn', 'Not Found'],
    open: ['badge-ok', 'Open'],
    paused: ['badge-warn', 'Paused'],
    closed: ['badge-danger', 'Closed'],
  };
  const [cls, label] = map[s] || ['badge-muted', status || 'Unknown'];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

// Track server-client clock skew so countdown timers stay accurate
let clockOffsetMs = 0;

export function syncServerClock(serverNow) {
  if (typeof serverNow === 'number' && Number.isFinite(serverNow)) {
    clockOffsetMs = serverNow - Date.now();
  }
}

export function serverNow() {
  return Date.now() + clockOffsetMs;
}

export async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && typeof body === 'object' && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers,
    body,
  });
  let data = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (data && typeof data.server_now === 'number') {
    syncServerClock(data.server_now);
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.code;
    err.details = data?.details;
    err.data = data;
    throw err;
  }
  return data;
}

export function toast(message, type = 'info', duration = 4200) {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    el.style.transition = 'all 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, duration);
}

export function confirmDialog({ title, message, confirmText = 'Confirm', danger = false }) {
  const dialog = document.getElementById('info-modal');
  const content = document.getElementById('info-modal-content');
  if (!dialog || !content) return Promise.resolve(window.confirm(message));

  return new Promise((resolve) => {
    content.innerHTML = `
      <div style="padding:1.35rem 1.4rem;">
        <h2 id="info-modal-title" style="margin:0 0 0.5rem;font-family:var(--font-display);font-size:1.2rem;">${esc(title)}</h2>
        <p class="muted" style="margin:0 0 1.25rem;font-size:0.9rem;">${esc(message)}</p>
        <div style="display:flex;justify-content:flex-end;gap:0.6rem;">
          <button type="button" class="btn btn-ghost" data-cancel>Cancel</button>
          <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-confirm>${esc(confirmText)}</button>
        </div>
      </div>
    `;
    const finish = (val) => {
      dialog.close();
      resolve(val);
    };
    content.querySelector('[data-cancel]').onclick = () => finish(false);
    content.querySelector('[data-confirm]').onclick = () => finish(true);
    dialog.oncancel = (e) => {
      e.preventDefault();
      finish(false);
    };
    dialog.showModal();
  });
}

export function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}
