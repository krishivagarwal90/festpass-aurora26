import {
  api, esc, formatINR, formatCountdown, serverNow, toast, statusBadge, confirmDialog, loadScript,
} from '../api.js';

export function renderCheckoutView(container, ctx, reservationId) {
  let reservation = null;
  let payments = [];
  let timer = null;
  let destroyed = false;
  let holdTotalMs = (ctx.appConfig?.hold_duration_seconds || 300) * 1000;

  const paint = () => {
    if (destroyed) return;
    if (!reservation) {
      container.innerHTML = `<div class="loading-state"><div class="spinner"></div><p>Loading reservation…</p></div>`;
      return;
    }

    const remainingMs = Math.max(0, reservation.expires_at - serverNow());
    const isHeld = reservation.status === 'held' && remainingMs > 0;
    const isConfirmed = reservation.status === 'confirmed';
    const isExpired = reservation.status === 'expired' || (reservation.status === 'held' && remainingMs <= 0);
    const isRefunded = reservation.status === 'expired_refunded';

    const circumference = 2 * Math.PI * 36;
    const frac = Math.min(1, Math.max(0, remainingMs / holdTotalMs));
    const dashOffset = circumference * (1 - frac);
    const urgent = remainingMs < 60_000;

    let statusPanel = '';
    if (isConfirmed) {
      statusPanel = `
        <div class="alert-box ok">
          <strong>Booking Confirmed!</strong> Your QR entry pass for <strong>Seat #${reservation.seat_number}</strong> is ready.
          ${reservation.notes ? `<div style="margin-top:0.35rem;font-size:0.82rem;">${esc(reservation.notes)}</div>` : ''}
        </div>
        <div style="display:flex;gap:0.7rem;flex-wrap:wrap;">
          <a href="/tickets" data-link class="btn btn-primary btn-lg">View My QR Ticket Pass →</a>
          <a href="/" data-link class="btn btn-ghost btn-lg">Back to Event</a>
        </div>
      `;
    } else if (isRefunded) {
      statusPanel = `
        <div class="alert-box warn">
          <strong>Sold Out After Expiry — Refund Initiated</strong><br/>
          Your payment arrived after the 5-minute hold expired and all 100 seats had filled. To avoid overbooking, no ticket was issued and an automatic refund was initiated.
        </div>
        <a href="/tickets" data-link class="btn btn-secondary">View Booking History</a>
      `;
    } else if (isExpired || reservation.status === 'cancelled') {
      statusPanel = `
        <div class="alert-box danger">
          <strong>${reservation.status === 'cancelled' ? 'Reservation Cancelled' : 'Hold Expired'}</strong><br/>
          Seat #${reservation.seat_number} has been released back to the available pool so other attendees can book fairly.
        </div>
        <a href="/" data-link class="btn btn-primary">Reserve Another Seat</a>
      `;
    } else {
      statusPanel = `
        <div class="countdown-card ${urgent ? 'urgent' : ''}" id="countdown-box">
          <svg class="countdown-ring" viewBox="0 0 84 84" aria-hidden="true">
            <circle cx="42" cy="42" r="36" fill="none" stroke="rgba(255,255,255,0.1)" stroke-width="6"/>
            <circle id="ring-progress" cx="42" cy="42" r="36" fill="none"
              stroke="${urgent ? '#f43f5e' : '#f59e0b'}" stroke-width="6" stroke-linecap="round"
              stroke-dasharray="${circumference}" stroke-dashoffset="${dashOffset}"
              transform="rotate(-90 42 42)"/>
          </svg>
          <div>
            <div class="muted" style="font-size:0.76rem;text-transform:uppercase;letter-spacing:0.08em;">Seat Hold Timer (Server Synced)</div>
            <div class="countdown-time" id="checkout-countdown">${formatCountdown(remainingMs)}</div>
            <div class="muted" style="font-size:0.8rem;">Seat #${reservation.seat_number} is exclusively locked for you.</div>
          </div>
        </div>

        <div id="checkout-alert" class="alert-box info" style="font-size:0.82rem;">
          ${ctx.appConfig?.razorpay_live
            ? '<strong>Razorpay Test Mode Active:</strong> Click below to open the real Razorpay Test Checkout widget. No real money is charged.'
            : '<strong>Sandbox Simulation Mode Active:</strong> Opens a Razorpay-style modal running the exact same server HMAC signature, webhook & auto-refund pipelines. Set <code>RAZORPAY_KEY_ID</code> in <code>.env</code> for live Test Mode.'}
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:0.75rem;margin-top:1rem;">
          <button type="button" class="btn btn-primary btn-lg" id="btn-pay" style="flex:1;min-width:220px;">
            Pay ${formatINR(reservation.amount_paise)} with Razorpay
          </button>
          <button type="button" class="btn btn-ghost btn-lg" id="btn-release">
            Cancel & Release Seat
          </button>
        </div>
      `;
    }

    const paymentsHtml = payments.length ? `
      <div class="card" style="margin-top:1.25rem;">
        <h3 class="card-title" style="margin-bottom:0.7rem;font-size:0.96rem;">Payment Attempts</h3>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr><th>Payment ID</th><th>Amount</th><th>Source</th><th>Status</th></tr>
            </thead>
            <tbody>
              ${payments.map((p) => `
                <tr>
                  <td class="mono" style="font-size:0.78rem;">${esc(p.razorpay_payment_id || p.razorpay_order_id)}</td>
                  <td class="mono">${formatINR(p.amount_paise)}</td>
                  <td><span class="muted" style="font-size:0.76rem;">${esc(p.source)}</span></td>
                  <td>${statusBadge(p.status)}${p.error_description ? `<div class="dim" style="font-size:0.72rem;margin-top:0.2rem;">${esc(p.error_description)}</div>` : ''}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    ` : '';

    container.innerHTML = `
      <div style="margin-bottom:1.1rem;">
        <a href="/" data-link class="muted" style="font-size:0.86rem;">← Back to Event & Seat Map</a>
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:0.75rem;margin-top:0.35rem;">
          <h1 style="font-family:var(--font-display);margin:0;font-size:1.7rem;">Checkout</h1>
          ${statusBadge(reservation.status)}
          <span class="mono muted" style="font-size:0.84rem;">${esc(reservation.code)}</span>
        </div>
      </div>

      <div class="checkout-grid">
        <div>
          <div class="card">
            ${statusPanel}
          </div>
          ${paymentsHtml}
        </div>

        <aside class="card">
          <h2 class="card-title" style="margin-bottom:0.9rem;">Order Summary</h2>
          <div class="summary-row">
            <span class="muted">Event</span>
            <strong>AURORA ’26 — Headline Night</strong>
          </div>
          <div class="summary-row">
            <span class="muted">Reserved Seat</span>
            <strong class="mono" style="color:var(--accent);font-size:1.05rem;">Seat #${reservation.seat_number}</strong>
          </div>
          <div class="summary-row">
            <span class="muted">Attendee</span>
            <span>${esc(reservation.user_name || ctx.user?.name)}</span>
          </div>
          <div class="summary-row">
            <span class="muted">Email</span>
            <span class="mono" style="font-size:0.8rem;">${esc(reservation.user_email || ctx.user?.email)}</span>
          </div>
          <div class="summary-row">
            <span class="muted">Razorpay Order</span>
            <span class="mono" style="font-size:0.78rem;">${esc(reservation.razorpay_order_id || 'Generated on Pay')}</span>
          </div>
          <div class="summary-row">
            <span class="muted">Base Ticket Price</span>
            <span class="mono">${formatINR(reservation.amount_paise)}</span>
          </div>
          <div class="summary-row summary-total">
            <span>Total Payable</span>
            <span class="mono" style="color:var(--accent);">${formatINR(reservation.amount_paise)}</span>
          </div>
          <p class="dim" style="font-size:0.76rem;margin:0.9rem 0 0;">
            Amount is locked server-side in paise (${reservation.amount_paise} INR paise). Client modifications are rejected automatically.
          </p>
        </aside>
      </div>
    `;

    const releaseBtn = container.querySelector('#btn-release');
    if (releaseBtn) {
      releaseBtn.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Release your seat hold?',
          message: `Seat #${reservation.seat_number} will immediately become available for other attendees.`,
          confirmText: 'Release Seat',
          danger: true,
        });
        if (!ok) return;
        releaseBtn.disabled = true;
        try {
          await api(`/api/reservations/${reservation.id}/release`, { method: 'POST' });
          toast(`Seat #${reservation.seat_number} released.`, 'info');
          await load();
        } catch (err) {
          toast(err.message, 'error');
          releaseBtn.disabled = false;
        }
      });
    }

    const payBtn = container.querySelector('#btn-pay');
    if (payBtn) {
      payBtn.addEventListener('click', () => startPayment(payBtn));
    }
  };

  const startPayment = async (btn) => {
    btn.disabled = true;
    btn.textContent = 'Creating Razorpay Order…';
    try {
      const order = await api(`/api/reservations/${reservation.id}/order`, { method: 'POST' });
      reservation.razorpay_order_id = order.order_id;

      if (order.mode === 'razorpay_test' && ctx.appConfig?.razorpay_live) {
        await openRealRazorpayCheckout(order);
      } else {
        openSandboxModal(order);
      }
    } catch (err) {
      toast(err.message, 'error');
      await load();
    } finally {
      if (btn && document.body.contains(btn)) {
        btn.disabled = false;
        btn.textContent = `Pay ${formatINR(reservation?.amount_paise || 19900)} with Razorpay`;
      }
    }
  };

  const openRealRazorpayCheckout = async (order) => {
    await loadScript('https://checkout.razorpay.com/v1/checkout.js');
    if (!window.Razorpay) {
      throw new Error('Could not load Razorpay Checkout SDK.');
    }
    const rzp = new window.Razorpay({
      key: order.key_id,
      amount: order.amount_paise,
      currency: order.currency,
      name: "AURORA '26 • FestPass",
      description: `Seat #${order.seat_number} (${order.reservation_code})`,
      order_id: order.order_id,
      prefill: {
        name: ctx.user?.name || '',
        email: ctx.user?.email || '',
        contact: ctx.user?.phone || '',
      },
      theme: { color: '#F59E0B' },
      handler: async (response) => {
        try {
          const verified = await api(`/api/reservations/${reservation.id}/verify-payment`, {
            method: 'POST',
            body: {
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            },
          });
          toast(`Payment verified! Outcome: ${verified.outcome}`, 'ok');
          await ctx.refreshSnapshot();
          await load();
        } catch (err) {
          toast(err.message, 'error');
          await load();
        }
      },
      modal: {
        ondismiss: () => {
          toast('Checkout closed. Your seat stays held until the 5-min timer expires.', 'info');
        },
      },
    });
    rzp.on('payment.failed', async (resp) => {
      const e = resp.error || {};
      await api(`/api/reservations/${reservation.id}/payment-failed`, {
        method: 'POST',
        body: {
          razorpay_order_id: order.order_id,
          razorpay_payment_id: e.metadata?.payment_id,
          error_code: e.code,
          error_description: e.description,
        },
      }).catch(() => {});
      toast(`Payment failed: ${e.description || 'Please retry before your hold expires.'}`, 'error');
      await load();
    });
    rzp.open();
  };

  const openSandboxModal = (order) => {
    const dialog = document.getElementById('sandbox-modal');
    const content = document.getElementById('sandbox-modal-content');
    let selectedMethod = 'upi';

    content.innerHTML = `
      <div class="rzp-header">
        <div>
          <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.12em;color:#bfdbfe;font-weight:700;">Sandbox Simulation • Razorpay Test Flow</div>
          <h2 id="sandbox-modal-title" style="margin:0.15rem 0 0;font-family:var(--font-display);font-size:1.15rem;color:#fff;">AURORA ’26 • Seat #${order.seat_number}</h2>
        </div>
        <div style="text-align:right;">
          <div class="mono" style="font-size:1.25rem;font-weight:700;color:#fff;">${formatINR(order.amount_paise)}</div>
          <div class="mono" style="font-size:0.68rem;color:#cbd5e1;">${esc(order.order_id)}</div>
        </div>
      </div>
      <div class="rzp-body">
        <div class="tab-bar" style="margin-bottom:0.85rem;">
          <button type="button" class="tab-btn active" data-method="upi">UPI</button>
          <button type="button" class="tab-btn" data-method="card">Card</button>
          <button type="button" class="tab-btn" data-method="netbanking">Netbanking</button>
        </div>

        <p class="muted" style="font-size:0.8rem;margin:0 0 0.5rem;">
          No real Razorpay keys are configured in <code>.env</code>. Choose a test scenario to execute the real backend HMAC verification, webhook &amp; refund pipelines:
        </p>

        <div class="rzp-scenarios">
          <button type="button" class="rzp-scenario-btn" data-scenario="success" style="border-color:var(--ok-border);background:rgba(16,185,129,0.08);">
            <strong style="color:#6ee7b7;">✓ Pay ₹199 (Normal Success)</strong>
            <small>Returns signed checkout payload → verified via HMAC-SHA256 → issues QR pass.</small>
          </button>
          <button type="button" class="rzp-scenario-btn" data-scenario="webhook_only">
            <strong style="color:#7dd3fc;">↻ Pay via Webhook Only (Tab Closed)</strong>
            <small>Simulates user losing internet after paying; signed Razorpay webhook confirms seat.</small>
          </button>
          <button type="button" class="rzp-scenario-btn" data-scenario="duplicate_webhook">
            <strong style="color:#c4b5fd;">⧉ Duplicate Webhook Delivery</strong>
            <small>Sends the exact same signed webhook twice to prove strict idempotency (1 ticket only).</small>
          </button>
          <button type="button" class="rzp-scenario-btn" data-scenario="late_after_expiry">
            <strong style="color:#fcd34d;">⏱ Late Payment After 5-Min Expiry</strong>
            <small>Expires hold first, then captures payment (recovers seat if free, auto-refunds if full).</small>
          </button>
          <button type="button" class="rzp-scenario-btn" data-scenario="amount_mismatch">
            <strong style="color:#fda4af;">⚠ Tampered Amount (₹10 instead of ₹199)</strong>
            <small>Server rejects underpayment, flags alert for organizer, and triggers auto-refund.</small>
          </button>
          <button type="button" class="rzp-scenario-btn" data-scenario="fail">
            <strong style="color:#fda4af;">✕ Simulate Bank Failure</strong>
            <small>Logs failed attempt while keeping your 5-minute seat hold alive for retry.</small>
          </button>
        </div>

        <div style="display:flex;justify-content:flex-end;margin-top:1rem;">
          <button type="button" class="btn btn-ghost btn-sm" id="sandbox-cancel">Cancel</button>
        </div>
      </div>
    `;

    content.querySelectorAll('[data-method]').forEach((b) => {
      b.addEventListener('click', () => {
        content.querySelectorAll('[data-method]').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        selectedMethod = b.dataset.method;
      });
    });

    content.querySelector('#sandbox-cancel').onclick = () => dialog.close();

    content.querySelectorAll('[data-scenario]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const scenario = btn.dataset.scenario;
        content.querySelectorAll('button').forEach((x) => (x.disabled = true));
        try {
          const sim = await api('/api/sandbox/pay', {
            method: 'POST',
            body: { reservation_id: reservation.id, scenario, method: selectedMethod },
          });

          if (scenario === 'success') {
            const verified = await api(`/api/reservations/${reservation.id}/verify-payment`, {
              method: 'POST',
              body: {
                razorpay_order_id: sim.razorpay_order_id,
                razorpay_payment_id: sim.razorpay_payment_id,
                razorpay_signature: sim.razorpay_signature,
                method: sim.method,
              },
            });
            toast(`Payment confirmed! Ticket ${verified.ticket?.ticket_code || ''} issued.`, 'ok');
          } else if (scenario === 'fail') {
            toast('Simulated bank decline logged. Seat remains held so you can retry.', 'warn');
          } else if (scenario === 'webhook_only') {
            toast(`Webhook recovered booking: ${sim.webhook?.outcome}`, 'ok');
          } else if (scenario === 'duplicate_webhook') {
            toast(`1st: ${sim.first?.outcome} | 2nd: ${sim.second?.status}`, 'ok', 6000);
          } else if (scenario === 'late_after_expiry') {
            toast(`Late payment outcome: ${sim.webhook?.outcome}`, 'warn', 6000);
          } else if (scenario === 'amount_mismatch') {
            toast(`Amount mismatch caught: ${sim.webhook?.outcome} (auto-refunded)`, 'error', 6000);
          }

          dialog.close();
          await ctx.refreshSnapshot();
          await load();
        } catch (err) {
          toast(err.message, 'error');
          dialog.close();
          await load();
        }
      });
    });

    dialog.showModal();
  };

  const updateTick = () => {
    if (!reservation || reservation.status !== 'held') return;
    const rem = reservation.expires_at - serverNow();
    const el = container.querySelector('#checkout-countdown');
    const ring = container.querySelector('#ring-progress');
    const box = container.querySelector('#countdown-box');
    if (el) el.textContent = formatCountdown(rem);
    if (ring) {
      const circumference = 2 * Math.PI * 36;
      const frac = Math.min(1, Math.max(0, rem / holdTotalMs));
      ring.setAttribute('stroke-dashoffset', String(circumference * (1 - frac)));
      ring.setAttribute('stroke', rem < 60_000 ? '#f43f5e' : '#f59e0b');
    }
    if (box) box.classList.toggle('urgent', rem < 60_000);
    if (rem <= 0) {
      load();
    }
  };

  const load = async () => {
    try {
      const data = await api(`/api/reservations/${reservationId}`);
      reservation = data.reservation;
      payments = data.payments || [];
      paint();
    } catch (err) {
      container.innerHTML = `
        <div class="empty-state">
          <h2>Reservation unavailable</h2>
          <p>${esc(err.message)}</p>
          <a href="/" data-link class="btn btn-primary" style="margin-top:1rem;">Back to Event</a>
        </div>
      `;
    }
  };

  load();
  timer = setInterval(updateTick, 1000);

  return {
    destroy() {
      destroyed = true;
      if (timer) clearInterval(timer);
    },
  };
}
