import {
  api, esc, formatINR, formatDateTime, formatTime, formatCountdown, serverNow, statusBadge, toast, confirmDialog,
} from '../api.js';

function playTone(ok = true) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ac = new AudioCtx();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.type = ok ? 'sine' : 'sawtooth';
    osc.frequency.setValueAtTime(ok ? 880 : 220, ac.currentTime);
    if (ok) osc.frequency.exponentialRampToValueAtTime(1175, ac.currentTime + 0.08);
    gain.gain.setValueAtTime(0.08, ac.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + (ok ? 0.18 : 0.3));
    osc.start();
    osc.stop(ac.currentTime + (ok ? 0.2 : 0.32));
  } catch { /* ignore audio errors */ }
}

export function renderOrganizerView(container, ctx) {
  let activeTab = 'overview';
  let overview = null;
  let transactions = [];
  let txStatus = 'all';
  let txQuery = '';
  let reservations = [];
  let rsvStatus = 'all';
  let checkinLogs = [];
  let orgTickets = [];
  let lastVerdict = null;
  let gateLabel = 'Main Gate A';
  let cameraStream = null;
  let scanLoopTimer = null;
  let lastScannedCode = '';
  let lastScannedAt = 0;
  let holdTimer = null;
  let destroyed = false;

  const stopCamera = () => {
    if (scanLoopTimer) {
      clearInterval(scanLoopTimer);
      scanLoopTimer = null;
    }
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
  };

  const paintShell = (bodyHtml) => {
    if (destroyed) return;
    const attention = overview?.kpis?.attention_count || 0;
    container.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;align-items:end;justify-content:space-between;gap:1rem;margin-bottom:1.1rem;">
        <div>
          <span class="hero-eyebrow" style="margin-bottom:0.4rem;">Organizer Command Center</span>
          <h1 style="font-family:var(--font-display);margin:0;font-size:1.85rem;">AURORA ’26 Operations</h1>
        </div>
        <div style="display:flex;gap:0.55rem;flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary btn-sm" id="org-refresh">↻ Refresh</button>
          <a href="/api/organizer/transactions/export.csv" class="btn btn-ghost btn-sm" download>⬇ Export CSV</a>
        </div>
      </div>

      <div class="subnav" role="tablist" aria-label="Organizer sections">
        <button type="button" class="subnav-btn ${activeTab === 'overview' ? 'active' : ''}" data-otab="overview">Overview & Seat Map</button>
        <button type="button" class="subnav-btn ${activeTab === 'checkin' ? 'active' : ''}" data-otab="checkin">Gate QR Check-In</button>
        <button type="button" class="subnav-btn ${activeTab === 'transactions' ? 'active' : ''}" data-otab="transactions">
          Transactions ${attention ? `<span class="badge badge-danger" style="margin-left:0.35rem;">${attention}</span>` : ''}
        </button>
        <button type="button" class="subnav-btn ${activeTab === 'reservations' ? 'active' : ''}" data-otab="reservations">Reservations & Holds</button>
      </div>

      <div id="org-tab-body">${bodyHtml}</div>
    `;

    container.querySelector('#org-refresh').onclick = () => loadCurrentTab();
    container.querySelectorAll('[data-otab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (activeTab === 'checkin' && btn.dataset.otab !== 'checkin') stopCamera();
        activeTab = btn.dataset.otab;
        loadCurrentTab();
      });
    });
  };

  const renderOverviewTab = () => {
    if (!overview) return paintShell(`<div class="loading-state"><div class="spinner"></div></div>`);
    const k = overview.kpis;
    const holderBySeat = new Map((overview.seat_holders || []).map((h) => [h.seat_number, h]));

    const seatButtons = (overview.seats || []).map((s) => {
      const h = holderBySeat.get(s.number);
      let cls = s.status;
      if (h?.ticket_status === 'used') cls = 'checked_in';
      const tip = h
        ? `Seat #${s.number} — ${h.attendee_name} (${h.ticket_code || h.reservation_code}, ${h.ticket_status || h.reservation_status})`
        : `Seat #${s.number} — Available`;
      return `<button type="button" class="seat ${cls}" data-org-seat="${s.number}" title="${esc(tip)}">${s.number}</button>`;
    }).join('');

    const alertsHtml = (overview.alert_payments || []).length ? `
      <div class="card" style="margin-top:1.25rem;border-color:var(--warn-border);">
        <div class="card-header">
          <h2 class="card-title">Reconciliation & Refund Log</h2>
          <span class="badge badge-warn">${overview.alert_payments.length} items</span>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr><th>Attendee</th><th>Seat</th><th>Payment ID</th><th>Amount</th><th>Status / Reason</th><th>Refund ID</th><th>Action</th></tr>
            </thead>
            <tbody>
              ${overview.alert_payments.map((p) => `
                <tr>
                  <td><strong>${esc(p.attendee_name)}</strong><div class="dim" style="font-size:0.74rem;">${esc(p.attendee_email)}</div></td>
                  <td class="mono">#${p.seat_number}</td>
                  <td class="mono" style="font-size:0.75rem;">${esc(p.razorpay_payment_id || p.razorpay_order_id)}</td>
                  <td class="mono">${formatINR(p.amount_paise)}</td>
                  <td>${statusBadge(p.status)}<div class="dim" style="font-size:0.72rem;margin-top:0.15rem;">${esc(p.refund_reason || p.error_description || '')}</div></td>
                  <td class="mono" style="font-size:0.74rem;">${esc(p.refund_id || '—')}</td>
                  <td>
                    ${p.status !== 'refunded' && p.razorpay_payment_id
                      ? `<button type="button" class="btn btn-danger btn-sm" data-refund-id="${p.id}">Issue Refund</button>`
                      : '<span class="dim" style="font-size:0.75rem;">Resolved</span>'}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : '';

    paintShell(`
      <div class="kpi-grid cols-6">
        <div class="kpi-card">
          <div class="kpi-label">Confirmed Seats</div>
          <div class="kpi-value ok">${k.confirmed} <span class="muted" style="font-size:1rem;">/ ${k.capacity}</span></div>
          <div class="kpi-sub">${k.available} currently available</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Active Holds (5m)</div>
          <div class="kpi-value warn">${k.held}</div>
          <div class="kpi-sub">${k.expired_holds} expired/released total</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Checked In</div>
          <div class="kpi-value">${k.checked_in} <span class="muted" style="font-size:1rem;">/ ${k.confirmed}</span></div>
          <div class="kpi-sub">${k.confirmed ? Math.round((k.checked_in / k.confirmed) * 100) : 0}% attendance</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Captured Revenue</div>
          <div class="kpi-value" style="color:var(--accent);">${formatINR(k.revenue_paise)}</div>
          <div class="kpi-sub">${k.captured_count} verified captures</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Failed Attempts</div>
          <div class="kpi-value">${k.failed_payments}</div>
          <div class="kpi-sub">did not overbook</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Refunds / Alerts</div>
          <div class="kpi-value ${k.attention_count ? 'danger' : ''}">${k.attention_count}</div>
          <div class="kpi-sub">${formatINR(k.refunded_paise)} total flagged/refunded</div>
        </div>
      </div>

      <div class="hero-grid" style="grid-template-columns:1.15fr 0.85fr;">
        <div class="seatmap-card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Live Venue Seat Map (Click Seat to Inspect)</h2>
              <p class="muted" style="margin:0.15rem 0 0;font-size:0.78rem;">Green glow = Checked in • Amber/Grey = Confirmed • Blue = On Hold</p>
            </div>
            <div style="display:flex;gap:0.4rem;align-items:center;">
              <label for="event-status-sel" class="muted" style="font-size:0.75rem;">Booking:</label>
              <select id="event-status-sel" class="select" style="width:auto;padding:0.35rem 0.65rem;font-size:0.8rem;">
                <option value="open" ${overview.event.status === 'open' ? 'selected' : ''}>Open</option>
                <option value="paused" ${overview.event.status === 'paused' ? 'selected' : ''}>Paused</option>
                <option value="closed" ${overview.event.status === 'closed' ? 'selected' : ''}>Closed</option>
              </select>
            </div>
          </div>
          <div class="stage-bar">▲ Main Stage ▲</div>
          <div class="seat-grid">${seatButtons}</div>
          <div id="seat-inspector" class="alert-box info" style="margin:0.9rem 0 0;font-size:0.82rem;">
            Click any seat number above to inspect holder details, ticket code, or check-in status.
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Recent Gate Scans</h2>
            <button type="button" class="btn btn-primary btn-sm" id="goto-scanner">Open Scanner →</button>
          </div>
          ${(overview.recent_checkins || []).length ? `
            <div style="display:grid;gap:0.55rem;">
              ${overview.recent_checkins.map((l) => `
                <div style="padding:0.65rem 0.8rem;border-radius:10px;background:var(--bg-input);border:1px solid var(--border);display:flex;justify-content:space-between;gap:0.7rem;align-items:start;">
                  <div style="min-width:0;">
                    <div style="margin-bottom:0.2rem;">${statusBadge(l.result)} <span class="dim" style="font-size:0.72rem;margin-left:0.3rem;">${esc(l.gate_label)}</span></div>
                    <div style="font-size:0.8rem;">${esc(l.message)}</div>
                  </div>
                  <span class="mono dim" style="font-size:0.7rem;white-space:nowrap;">${esc(formatTime(l.scanned_at))}</span>
                </div>
              `).join('')}
            </div>
          ` : `<p class="muted" style="font-size:0.86rem;">No gate scans logged yet.</p>`}
        </div>
      </div>

      ${alertsHtml}
    `);

    container.querySelector('#goto-scanner').onclick = () => {
      activeTab = 'checkin';
      loadCurrentTab();
    };

    container.querySelector('#event-status-sel').onchange = async (e) => {
      try {
        await api('/api/organizer/event/status', { method: 'POST', body: { status: e.target.value } });
        toast(`Event booking status updated to "${e.target.value}".`, 'ok');
        await loadCurrentTab();
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    container.querySelectorAll('[data-org-seat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = Number.parseInt(btn.dataset.orgSeat, 10);
        const h = holderBySeat.get(s);
        const box = container.querySelector('#seat-inspector');
        if (!h) {
          box.innerHTML = `<strong>Seat #${s}</strong> is currently <strong>Available</strong> for booking.`;
          return;
        }
        box.innerHTML = `
          <strong>Seat #${s}</strong> — ${esc(h.attendee_name)} (<span class="mono">${esc(h.attendee_email)}</span>)<br/>
          Code: <span class="mono">${esc(h.ticket_code || h.reservation_code)}</span> • Status: ${statusBadge(h.ticket_status || h.reservation_status)}
          ${h.checked_in_at ? ` • Checked in at ${esc(formatDateTime(h.checked_in_at))}` : ''}
        `;
      });
    });

    container.querySelectorAll('[data-refund-id]').forEach((btn) => {
      btn.addEventListener('click', () => handleRefund(btn.dataset.refundId));
    });
  };

  const renderCheckinTab = () => {
    const verdictHtml = lastVerdict ? `
      <div class="verdict-card ${lastVerdict.valid ? 'valid' : lastVerdict.result === 'ALREADY_USED' || lastVerdict.result === 'INVALID_SIGNATURE' ? 'invalid' : 'warn'}" role="alert" aria-live="assertive">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.6rem;margin-bottom:0.35rem;">
          <h3 class="verdict-title" style="color:${lastVerdict.valid ? '#6ee7b7' : '#fda4af'};">
            ${lastVerdict.valid ? '✓ ENTRY APPROVED' : `✕ DENIED — ${esc(lastVerdict.result.replace(/_/g, ' '))}`}
          </h3>
          ${statusBadge(lastVerdict.result)}
        </div>
        <p style="margin:0;font-size:0.95rem;">${esc(lastVerdict.message)}</p>
        ${lastVerdict.ticket ? `
          <div style="margin-top:0.75rem;padding-top:0.7rem;border-top:1px solid rgba(255,255,255,0.12);display:flex;flex-wrap:wrap;gap:0.8rem 1.5rem;font-size:0.84rem;">
            <span>Attendee: <strong>${esc(lastVerdict.ticket.attendee_name)}</strong></span>
            <span>Seat: <strong class="mono" style="color:var(--accent);">#${lastVerdict.ticket.seat_number}</strong></span>
            <span>Code: <span class="mono">${esc(lastVerdict.ticket.ticket_code)}</span></span>
          </div>
        ` : ''}
      </div>
    ` : `
      <div class="verdict-card" style="background:var(--bg-input);">
        <h3 class="verdict-title muted" style="font-size:1.1rem;">Ready to Scan</h3>
        <p class="muted" style="margin:0;font-size:0.86rem;">Start your camera scanner or paste a signed QR token / ticket code (<span class="mono">AUR26-XXXX-YYYY</span>) below.</p>
      </div>
    `;

    const sampleTicket = orgTickets.find((t) => t.status === 'active') || orgTickets[0] || null;

    paintShell(`
      <div class="scanner-grid">
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Live Camera QR Scanner</h2>
            <select id="gate-select" class="select" style="width:auto;padding:0.35rem 0.65rem;font-size:0.8rem;">
              <option ${gateLabel === 'Main Gate A' ? 'selected' : ''}>Main Gate A</option>
              <option ${gateLabel === 'Main Gate B' ? 'selected' : ''}>Main Gate B</option>
              <option ${gateLabel === 'VIP Entry' ? 'selected' : ''}>VIP Entry</option>
            </select>
          </div>

          <div class="camera-box" id="camera-box">
            <video id="qr-video" playsinline muted class="hidden"></video>
            <div class="scan-reticle hidden" id="scan-reticle"></div>
            <div id="camera-placeholder" style="text-align:center;padding:1.5rem;color:var(--text-muted);">
              <p style="margin:0 0 0.7rem;font-size:0.9rem;">Camera scanner idle</p>
              <p class="dim" style="margin:0;font-size:0.78rem;">Uses native <code>BarcodeDetector</code> API in Chrome/Edge/Android, or use manual entry alongside.</p>
            </div>
          </div>

          <div style="display:flex;gap:0.6rem;margin-top:0.9rem;">
            <button type="button" class="btn btn-primary" id="btn-start-cam" style="flex:1;">Start Camera Scanner</button>
            <button type="button" class="btn btn-ghost hidden" id="btn-stop-cam">Stop Camera</button>
          </div>
        </div>

        <div>
          ${verdictHtml}

          <div class="card">
            <h2 class="card-title" style="margin-bottom:0.75rem;">Manual Token / Ticket Code Entry</h2>
            <form id="manual-scan-form">
              <div class="field">
                <label for="scan-token-input">Signed QR Token (FP1.…) or Ticket Code (AUR26-…)</label>
                <input id="scan-token-input" type="text" class="input mono" placeholder="FP1.1.abc123... or AUR26-XXXX-YYYY" autocomplete="off" />
              </div>
              <div style="display:flex;gap:0.6rem;flex-wrap:wrap;">
                <button type="submit" class="btn btn-primary" style="flex:1;">Validate & Check In</button>
                <button type="button" class="btn btn-secondary" id="btn-dry-run">Verify Only (No Check-In)</button>
              </div>
            </form>

            <div class="demo-box">
              <div class="muted" style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;margin-bottom:0.5rem;">Quick Security Test Vectors</div>
              <div style="display:flex;flex-wrap:wrap;gap:0.45rem;">
                ${sampleTicket ? `<button type="button" class="btn btn-ok btn-sm" id="test-valid-qr">Test Real Ticket (${esc(sampleTicket.ticket_code)})</button>` : ''}
                <button type="button" class="btn btn-danger btn-sm" id="test-tampered-qr">Test Tampered QR Signature</button>
                <button type="button" class="btn btn-ghost btn-sm" id="test-fake-code">Test Unknown Code</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:1.35rem;">
        <div class="card-header">
          <h2 class="card-title">Check-In Audit Log</h2>
          <span class="badge badge-muted">${checkinLogs.length} scans</span>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr><th>Time</th><th>Gate</th><th>Result</th><th>Ticket / Seat</th><th>Details</th><th>Scanned By</th></tr>
            </thead>
            <tbody>
              ${checkinLogs.length ? checkinLogs.map((l) => `
                <tr>
                  <td class="mono muted" style="font-size:0.76rem;white-space:nowrap;">${esc(formatDateTime(l.scanned_at))}</td>
                  <td style="font-size:0.8rem;">${esc(l.gate_label)}</td>
                  <td>${statusBadge(l.result)}</td>
                  <td class="mono" style="font-size:0.78rem;">${l.ticket_code ? `${esc(l.ticket_code)} • #${l.seat_number}` : '—'}</td>
                  <td style="font-size:0.8rem;">${esc(l.message)}</td>
                  <td class="muted" style="font-size:0.78rem;">${esc(l.scanner_name || '—')}</td>
                </tr>
              `).join('') : `<tr><td colspan="6" class="muted" style="text-align:center;padding:1.5rem;">No scans recorded yet.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>
    `);

    const gateSelect = container.querySelector('#gate-select');
    gateSelect.onchange = () => { gateLabel = gateSelect.value; };

    const performScan = async (token, dryRun = false) => {
      try {
        const res = await api('/api/organizer/checkins/scan', {
          method: 'POST',
          body: { token, gate_label: gateLabel, dry_run: dryRun },
        });
        lastVerdict = res;
        playTone(true);
        toast(res.message, 'ok');
      } catch (err) {
        if (err.data && err.data.result) {
          lastVerdict = err.data;
        } else {
          lastVerdict = { valid: false, result: 'MALFORMED_TOKEN', message: err.message };
        }
        playTone(false);
        toast(lastVerdict.message, 'error');
      }
      await loadCheckinData();
    };

    container.querySelector('#manual-scan-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const val = container.querySelector('#scan-token-input').value.trim();
      if (!val) return toast('Enter a QR token or ticket code.', 'warn');
      performScan(val, false);
    });

    container.querySelector('#btn-dry-run').addEventListener('click', () => {
      const val = container.querySelector('#scan-token-input').value.trim();
      if (!val) return toast('Enter a QR token or ticket code.', 'warn');
      performScan(val, true);
    });

    const testValid = container.querySelector('#test-valid-qr');
    if (testValid && sampleTicket) {
      testValid.onclick = () => performScan(sampleTicket.qr_token, false);
    }
    container.querySelector('#test-tampered-qr').onclick = () => {
      performScan('FP1.1.FAKENONCE.deadbeefdeadbeefdeadbeef', false);
    };
    container.querySelector('#test-fake-code').onclick = () => {
      performScan('AUR26-FAKE-9999', false);
    };

    // Camera QR Scanning via native BarcodeDetector
    const startBtn = container.querySelector('#btn-start-cam');
    const stopBtn = container.querySelector('#btn-stop-cam');
    const video = container.querySelector('#qr-video');
    const reticle = container.querySelector('#scan-reticle');
    const placeholder = container.querySelector('#camera-placeholder');

    startBtn.onclick = async () => {
      if (!('BarcodeDetector' in window)) {
        toast('Your browser lacks native BarcodeDetector. Use manual token entry or Chrome/Edge.', 'warn', 5500);
        return;
      }
      try {
        cameraStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        video.srcObject = cameraStream;
        await video.play();
        video.classList.remove('hidden');
        reticle.classList.remove('hidden');
        placeholder.classList.add('hidden');
        startBtn.classList.add('hidden');
        stopBtn.classList.remove('hidden');

        const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        scanLoopTimer = setInterval(async () => {
          if (video.readyState < 2) return;
          try {
            const codes = await detector.detect(video);
            if (codes.length && codes[0].rawValue) {
              const raw = codes[0].rawValue;
              const now = Date.now();
              if (raw === lastScannedCode && now - lastScannedAt < 3500) return;
              lastScannedCode = raw;
              lastScannedAt = now;
              performScan(raw, false);
            }
          } catch { /* ignore frame errors */ }
        }, 350);
      } catch (err) {
        toast(`Camera unavailable: ${err.message}`, 'error');
      }
    };

    stopBtn.onclick = () => {
      stopCamera();
      video.classList.add('hidden');
      reticle.classList.add('hidden');
      placeholder.classList.remove('hidden');
      startBtn.classList.remove('hidden');
      stopBtn.classList.add('hidden');
    };
  };

  const renderTransactionsTab = () => {
    const statuses = [
      ['all', 'All'],
      ['captured', 'Captured'],
      ['failed', 'Failed'],
      ['refund_pending', 'Refund Pending'],
      ['refunded', 'Refunded'],
      ['amount_mismatch', 'Mismatch'],
      ['duplicate_captured', 'Duplicate'],
    ];

    paintShell(`
      <div class="toolbar">
        <div class="filter-pills">
          ${statuses.map(([val, label]) => `
            <button type="button" class="filter-pill ${txStatus === val ? 'active' : ''}" data-tx-filter="${val}">${label}</button>
          `).join('')}
        </div>
        <div style="display:flex;gap:0.5rem;">
          <input id="tx-search" type="search" class="input" placeholder="Search attendee, order, pay ID…" value="${esc(txQuery)}" style="width:240px;padding:0.45rem 0.75rem;font-size:0.84rem;" />
          <button type="button" class="btn btn-secondary btn-sm" id="tx-search-btn">Search</button>
        </div>
      </div>

      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Order / Payment ID</th>
              <th>Attendee</th>
              <th>Seat</th>
              <th>Amount</th>
              <th>Source</th>
              <th>Status</th>
              <th>Ticket</th>
              <th>Updated</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${transactions.length ? transactions.map((p) => `
              <tr>
                <td>
                  <div class="mono" style="font-size:0.74rem;">${esc(p.razorpay_order_id)}</div>
                  ${p.razorpay_payment_id ? `<div class="mono muted" style="font-size:0.7rem;">${esc(p.razorpay_payment_id)}</div>` : ''}
                </td>
                <td>
                  <strong>${esc(p.attendee_name)}</strong>
                  <div class="dim" style="font-size:0.72rem;">${esc(p.attendee_email)}</div>
                </td>
                <td class="mono">#${p.seat_number}</td>
                <td class="mono">${formatINR(p.amount_paise)}</td>
                <td><span class="muted" style="font-size:0.74rem;">${esc(p.source)}</span></td>
                <td>
                  ${statusBadge(p.status)}
                  ${p.refund_id ? `<div class="mono dim" style="font-size:0.68rem;margin-top:0.15rem;">${esc(p.refund_id)}</div>` : ''}
                </td>
                <td class="mono" style="font-size:0.74rem;">${esc(p.ticket_code || '—')}</td>
                <td class="muted" style="font-size:0.75rem;white-space:nowrap;">${esc(formatDateTime(p.updated_at))}</td>
                <td>
                  <div style="display:flex;gap:0.35rem;">
                    <button type="button" class="btn btn-ghost btn-sm" data-reconcile="${p.reservation_id}">Reconcile</button>
                    ${p.razorpay_payment_id && p.status !== 'refunded' && p.status !== 'failed'
                      ? `<button type="button" class="btn btn-danger btn-sm" data-refund-id="${p.id}">Refund</button>`
                      : ''}
                  </div>
                </td>
              </tr>
            `).join('') : `<tr><td colspan="9" class="muted" style="text-align:center;padding:2rem;">No matching transactions.</td></tr>`}
          </tbody>
        </table>
      </div>
    `);

    container.querySelectorAll('[data-tx-filter]').forEach((b) => {
      b.onclick = () => {
        txStatus = b.dataset.txFilter;
        loadTransactionsData();
      };
    });
    const runSearch = () => {
      txQuery = container.querySelector('#tx-search').value.trim();
      loadTransactionsData();
    };
    container.querySelector('#tx-search-btn').onclick = runSearch;
    container.querySelector('#tx-search').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runSearch();
    });
    container.querySelectorAll('[data-reconcile]').forEach((b) => {
      b.onclick = async () => {
        try {
          const res = await api(`/api/organizer/reservations/${b.dataset.reconcile}/reconcile`, { method: 'POST' });
          toast(res.message || `Reconciled: ${res.status}`, 'info', 5000);
          await loadTransactionsData();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    });
    container.querySelectorAll('[data-refund-id]').forEach((b) => {
      b.onclick = () => handleRefund(b.dataset.refundId);
    });
  };

  const renderReservationsTab = () => {
    const statuses = [
      ['all', 'All'],
      ['held', 'Active Holds'],
      ['confirmed', 'Confirmed'],
      ['expired', 'Expired'],
      ['cancelled', 'Cancelled'],
      ['expired_refunded', 'Expired • Refunded'],
    ];

    paintShell(`
      <div class="toolbar">
        <div class="filter-pills">
          ${statuses.map(([val, label]) => `
            <button type="button" class="filter-pill ${rsvStatus === val ? 'active' : ''}" data-rsv-filter="${val}">${label}</button>
          `).join('')}
        </div>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sweep">Sweep Expired Holds Now</button>
      </div>

      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr><th>Reservation</th><th>Attendee</th><th>Seat</th><th>Status</th><th>Timer / Reason</th><th>Created</th><th>Action</th></tr>
          </thead>
          <tbody>
            ${reservations.length ? reservations.map((r) => `
              <tr>
                <td>
                  <div class="mono" style="font-weight:600;font-size:0.8rem;">${esc(r.code)}</div>
                  ${r.razorpay_order_id ? `<div class="mono dim" style="font-size:0.68rem;">${esc(r.razorpay_order_id)}</div>` : ''}
                </td>
                <td><strong>${esc(r.attendee_name)}</strong><div class="dim" style="font-size:0.72rem;">${esc(r.attendee_email)}</div></td>
                <td class="mono">#${r.seat_number}</td>
                <td>${statusBadge(r.status)}</td>
                <td>
                  ${r.status === 'held'
                    ? `<span class="mono" style="color:var(--accent);font-weight:600;" data-org-exp="${r.expires_at}">--:--</span>`
                    : `<span class="muted" style="font-size:0.76rem;">${esc(r.notes || r.release_reason || r.ticket_code || '—')}</span>`}
                </td>
                <td class="muted" style="font-size:0.75rem;white-space:nowrap;">${esc(formatDateTime(r.created_at))}</td>
                <td>
                  <div style="display:flex;gap:0.35rem;">
                    ${r.status === 'held' ? `<button type="button" class="btn btn-danger btn-sm" data-org-release="${r.id}">Release</button>` : ''}
                    ${r.razorpay_order_id ? `<button type="button" class="btn btn-ghost btn-sm" data-reconcile="${r.id}">Reconcile</button>` : ''}
                  </div>
                </td>
              </tr>
            `).join('') : `<tr><td colspan="7" class="muted" style="text-align:center;padding:2rem;">No reservations found.</td></tr>`}
          </tbody>
        </table>
      </div>
    `);

    container.querySelectorAll('[data-rsv-filter]').forEach((b) => {
      b.onclick = () => {
        rsvStatus = b.dataset.rsvFilter;
        loadReservationsData();
      };
    });

    container.querySelector('#btn-sweep').onclick = async () => {
      try {
        const res = await api('/api/organizer/sweep', { method: 'POST' });
        toast(`Sweeper complete: released ${res.expired_count} expired hold(s).`, 'ok');
        await loadReservationsData();
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    container.querySelectorAll('[data-org-release]').forEach((b) => {
      b.onclick = async () => {
        const ok = await confirmDialog({
          title: 'Release active seat hold?',
          message: 'This immediately frees the seat back into the public pool.',
          confirmText: 'Release Seat',
          danger: true,
        });
        if (!ok) return;
        try {
          await api(`/api/organizer/reservations/${b.dataset.orgRelease}/release`, { method: 'POST' });
          toast('Hold released.', 'info');
          await loadReservationsData();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    });

    container.querySelectorAll('[data-reconcile]').forEach((b) => {
      b.onclick = async () => {
        try {
          const res = await api(`/api/organizer/reservations/${b.dataset.reconcile}/reconcile`, { method: 'POST' });
          toast(res.message || `Reconciled: ${res.status}`, 'info', 5000);
          await loadReservationsData();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    });

    tickOrgHolds();
  };

  const handleRefund = async (paymentId) => {
    const ok = await confirmDialog({
      title: 'Issue full ₹199 refund?',
      message: 'This triggers a refund via Razorpay (or simulated refund in sandbox mode) and revokes any linked ticket.',
      confirmText: 'Issue Refund',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await api(`/api/organizer/payments/${paymentId}/refund`, {
        method: 'POST',
        body: { reason: 'organizer_manual_refund' },
      });
      toast(`Refund processed (${res.refund?.id || 'done'}).`, 'ok');
      await loadCurrentTab();
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const loadOverviewData = async () => {
    overview = await api('/api/organizer/overview');
    renderOverviewTab();
  };

  const loadCheckinData = async () => {
    const [logsRes, tRes] = await Promise.all([
      api('/api/organizer/checkins'),
      api('/api/organizer/tickets'),
    ]);
    checkinLogs = logsRes.logs || [];
    orgTickets = tRes.tickets || [];
    renderCheckinTab();
  };

  const loadTransactionsData = async () => {
    const params = new URLSearchParams({ status: txStatus });
    if (txQuery) params.set('q', txQuery);
    const res = await api(`/api/organizer/transactions?${params.toString()}`);
    transactions = res.transactions || [];
    renderTransactionsTab();
  };

  const loadReservationsData = async () => {
    const res = await api(`/api/organizer/reservations?status=${encodeURIComponent(rsvStatus)}`);
    reservations = res.reservations || [];
    renderReservationsTab();
  };

  const loadCurrentTab = async () => {
    try {
      if (activeTab === 'overview') await loadOverviewData();
      else if (activeTab === 'checkin') await loadCheckinData();
      else if (activeTab === 'transactions') await loadTransactionsData();
      else if (activeTab === 'reservations') await loadReservationsData();
    } catch (err) {
      paintShell(`<div class="alert-box danger">${esc(err.message)}</div>`);
    }
  };

  const tickOrgHolds = () => {
    container.querySelectorAll('[data-org-exp]').forEach((el) => {
      const rem = Number(el.dataset.orgExp) - serverNow();
      el.textContent = formatCountdown(rem);
    });
  };

  loadCurrentTab();
  holdTimer = setInterval(tickOrgHolds, 1000);

  return {
    onSnapshot() {
      if (activeTab === 'overview') loadOverviewData();
    },
    destroy() {
      destroyed = true;
      stopCamera();
      if (holdTimer) clearInterval(holdTimer);
    },
  };
}
