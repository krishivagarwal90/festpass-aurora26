import { api, esc, formatINR, formatCountdown, serverNow, toast, statusBadge } from '../api.js';

export function renderEventView(container, ctx) {
  let selectedSeat = null;
  let activeHold = null;
  let holdTimer = null;
  let destroyed = false;

  const paint = () => {
    const snap = ctx.snapshot;
    if (!snap || destroyed) return;
    const { event, stats } = snap;
    const seats = snap.seats || [];
    const confirmedPct = Math.round((stats.confirmed / stats.capacity) * 100);
    const heldPct = Math.round((stats.held / stats.capacity) * 100);
    const isSoldOut = stats.available === 0;
    const isPaused = event.status !== 'open';

    const eventDate = new Date(event.event_date);
    const doorsDate = new Date(event.doors_open);
    const dateStr = eventDate.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    const timeStr = eventDate.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    const doorsStr = doorsDate.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

    // Clear selection if seat was grabbed by someone else
    if (selectedSeat !== null) {
      const seatObj = seats.find((s) => s.number === selectedSeat);
      if (!seatObj || seatObj.status !== 'available') selectedSeat = null;
    }

    const holdBannerHtml = activeHold ? `
      <div class="hold-banner" role="status">
        <div>
          <strong>You are holding Seat #${activeHold.seat_number}</strong>
          <div class="muted" style="font-size:0.84rem;">
            Reservation <span class="mono">${esc(activeHold.code)}</span> • Expires in
            <strong class="mono" id="event-hold-countdown" style="color:var(--accent);">--:--</strong>
          </div>
        </div>
        <div style="display:flex;gap:0.55rem;">
          <a href="/checkout/${activeHold.id}" data-link class="btn btn-primary btn-sm">Complete Payment →</a>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-release-banner">Release Seat</button>
        </div>
      </div>
    ` : '';

    const ctaLabel = activeHold
      ? `Resume Seat #${activeHold.seat_number} Checkout`
      : isPaused
        ? `Booking ${event.status === 'paused' ? 'Paused' : 'Closed'}`
        : isSoldOut
          ? 'Sold Out — Watch for Releases'
          : selectedSeat
            ? `Hold Seat #${selectedSeat} (5 min)`
            : 'Reserve Best Available Seat';

    const seatButtons = seats.map((s) => {
      const isSelected = selectedSeat === s.number && s.status === 'available';
      const cls = isSelected ? 'selected' : s.status;
      const disabled = s.status !== 'available';
      const label =
        s.status === 'available' ? `Seat ${s.number}, available` :
        s.status === 'held' ? `Seat ${s.number}, temporarily held` :
        s.status === 'mine_held' ? `Seat ${s.number}, held by you` :
        s.status === 'mine_confirmed' ? `Seat ${s.number}, your confirmed ticket` :
        `Seat ${s.number}, sold`;
      return `<button type="button" class="seat ${cls}" data-seat="${s.number}" aria-label="${label}" aria-pressed="${isSelected}" ${disabled ? 'disabled' : ''}>${s.number}</button>`;
    }).join('');

    container.innerHTML = `
      ${holdBannerHtml}

      <section class="hero-grid">
        <div>
          <div class="hero-eyebrow">
            <span>College Fest Headline Event</span>
            <span>•</span>
            ${statusBadge(event.status)}
          </div>
          <h1 class="hero-title">AURORA ’26<br/><span>Headline Night</span></h1>
          <p class="hero-desc">${esc(event.description)}</p>

          <div class="event-meta-grid">
            <div class="meta-tile">
              <div class="meta-label">Date & Showtime</div>
              <div class="meta-value">${esc(dateStr)} • ${esc(timeStr)}</div>
            </div>
            <div class="meta-tile">
              <div class="meta-label">Venue</div>
              <div class="meta-value">${esc(event.venue)}</div>
            </div>
            <div class="meta-tile">
              <div class="meta-label">Doors Open</div>
              <div class="meta-value">${esc(doorsStr)} (QR Gate Entry)</div>
            </div>
            <div class="meta-tile">
              <div class="meta-label">Fair Booking Rule</div>
              <div class="meta-value">5-min hold • Max ${event.max_tickets_per_user} per account</div>
            </div>
          </div>

          <div class="booking-bar">
            <div class="price-block">
              <div class="price-amount">${formatINR(event.price_paise)}</div>
              <div class="price-sub">per reserved seat • Razorpay Test Mode</div>
            </div>
            ${selectedSeat ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-clear-seat">Clear Seat #${selectedSeat}</button>` : ''}
            <button type="button" class="btn btn-primary btn-lg" id="btn-reserve" ${(!activeHold && (isSoldOut || isPaused)) ? 'disabled' : ''}>
              ${esc(ctaLabel)}
            </button>
          </div>
        </div>

        <aside class="seatmap-card" aria-label="Interactive seat map">
          <div class="card-header" style="margin-bottom:0.8rem;">
            <div>
              <h2 class="card-title">Live Seat Map</h2>
              <p class="muted" style="margin:0.15rem 0 0;font-size:0.78rem;">
                Click any green seat to choose it, or use auto-assign for fastest checkout.
              </p>
            </div>
            <span class="badge ${isSoldOut ? 'badge-danger' : 'badge-ok'} mono">${stats.available} / ${stats.capacity} LEFT</span>
          </div>

          <div class="stage-bar">▲ Main Stage & Sound Rig ▲</div>
          <div class="seat-grid" role="group" aria-label="100 auditorium seats">${seatButtons}</div>

          <div class="capacity-bar" aria-label="Capacity breakdown">
            <div class="cap-seg-confirmed" style="width:${confirmedPct}%" title="Confirmed: ${stats.confirmed}"></div>
            <div class="cap-seg-held" style="width:${heldPct}%" title="On Hold: ${stats.held}"></div>
          </div>

          <div class="seat-legend">
            <span class="legend-item"><span class="legend-swatch" style="background:rgba(16,185,129,0.2);border-color:var(--ok);"></span>Available</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--ok);"></span>Selected</span>
            <span class="legend-item"><span class="legend-swatch" style="background:rgba(56,189,248,0.2);border-color:#38bdf8;"></span>On Hold (5m)</span>
            <span class="legend-item"><span class="legend-swatch" style="background:rgba(255,255,255,0.06);"></span>Confirmed</span>
            ${ctx.user ? `<span class="legend-item"><span class="legend-swatch" style="background:var(--accent);"></span>Yours</span>` : ''}
          </div>
        </aside>
      </section>

      <section class="kpi-grid" aria-label="Live event stats">
        <div class="kpi-card">
          <div class="kpi-label">Available Seats</div>
          <div class="kpi-value ${isSoldOut ? 'danger' : 'ok'}">${stats.available}</div>
          <div class="kpi-sub">out of ${stats.capacity} total seats</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Active 5-Min Holds</div>
          <div class="kpi-value warn">${stats.held}</div>
          <div class="kpi-sub">auto-released if unpaid</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Confirmed Bookings</div>
          <div class="kpi-value">${stats.confirmed}</div>
          <div class="kpi-sub">verified & QR issued</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Checked In at Venue</div>
          <div class="kpi-value">${stats.checked_in}</div>
          <div class="kpi-sub">one-time entry scans</div>
        </div>
      </section>

      <section class="steps-grid" aria-label="How booking works">
        <div class="step-card">
          <div class="step-num">01 / LOCK</div>
          <h3>Atomic 5-Minute Hold</h3>
          <p>Seat selection runs inside an isolated SQLite <span class="mono">BEGIN IMMEDIATE</span> transaction so simultaneous clicks never double-book a seat.</p>
        </div>
        <div class="step-card">
          <div class="step-num">02 / PAY</div>
          <h3>Verified Razorpay Checkout</h3>
          <p>Server-side ₹199 orders, HMAC-SHA256 signature verification, and idempotent webhooks protect against duplicate charges and dropped tabs.</p>
        </div>
        <div class="step-card">
          <div class="step-num">03 / ENTER</div>
          <h3>Signed One-Time QR Pass</h3>
          <p>Every confirmed seat issues a tamper-evident QR pass that validates atomically at the gate—stopping screenshots and double entry instantly.</p>
        </div>
      </section>
    `;

    // Wire events
    container.querySelectorAll('.seat.available').forEach((btn) => {
      btn.addEventListener('click', () => {
        const num = Number.parseInt(btn.dataset.seat, 10);
        selectedSeat = selectedSeat === num ? null : num;
        paint();
      });
    });

    const clearBtn = container.querySelector('#btn-clear-seat');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        selectedSeat = null;
        paint();
      });
    }

    const releaseBannerBtn = container.querySelector('#btn-release-banner');
    if (releaseBannerBtn && activeHold) {
      releaseBannerBtn.addEventListener('click', async () => {
        releaseBannerBtn.disabled = true;
        try {
          await api(`/api/reservations/${activeHold.id}/release`, { method: 'POST' });
          toast(`Seat #${activeHold.seat_number} released back to the pool.`, 'info');
          activeHold = null;
          await ctx.refreshSnapshot();
          paint();
        } catch (err) {
          toast(err.message, 'error');
          releaseBannerBtn.disabled = false;
        }
      });
    }

    const reserveBtn = container.querySelector('#btn-reserve');
    if (reserveBtn) {
      reserveBtn.addEventListener('click', async () => {
        if (activeHold) {
          ctx.navigate(`/checkout/${activeHold.id}`);
          return;
        }
        if (!ctx.user) {
          toast('Please sign in or create an account to reserve a seat.', 'info');
          ctx.navigate('/login');
          return;
        }
        reserveBtn.disabled = true;
        reserveBtn.textContent = 'Locking seat…';
        try {
          const data = await api('/api/reservations', {
            method: 'POST',
            body: { seat_number: selectedSeat },
          });
          toast(`Seat #${data.reservation.seat_number} held for 5 minutes!`, 'ok');
          ctx.navigate(`/checkout/${data.reservation.id}`);
        } catch (err) {
          toast(err.message, 'error');
          if (err.details?.reservation_id) {
            ctx.navigate(`/checkout/${err.details.reservation_id}`);
            return;
          }
          await ctx.refreshSnapshot();
          paint();
        }
      });
    }

    updateHoldClock();
  };

  const updateHoldClock = () => {
    const el = container.querySelector('#event-hold-countdown');
    if (!el || !activeHold) return;
    const remaining = activeHold.expires_at - serverNow();
    el.textContent = formatCountdown(remaining);
    if (remaining <= 0) {
      activeHold = null;
      ctx.refreshSnapshot().then(paint);
    }
  };

  const loadActiveHold = async () => {
    if (!ctx.user) {
      activeHold = null;
      return;
    }
    try {
      const data = await api('/api/reservations/mine');
      activeHold = (data.reservations || []).find((r) => r.status === 'held') || null;
    } catch {
      activeHold = null;
    }
  };

  const init = async () => {
    await Promise.all([ctx.refreshSnapshot(), loadActiveHold()]);
    paint();
    holdTimer = setInterval(updateHoldClock, 1000);
  };

  init();

  return {
    onSnapshot() {
      paint();
    },
    destroy() {
      destroyed = true;
      if (holdTimer) clearInterval(holdTimer);
    },
  };
}
