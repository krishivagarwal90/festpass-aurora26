import { api, esc, formatINR, formatDateTime, formatCountdown, serverNow, statusBadge, toast, confirmDialog } from '../api.js';

export function renderTicketsView(container, ctx) {
  let tickets = [];
  let reservations = [];
  let timer = null;
  let destroyed = false;

  const paint = () => {
    if (destroyed) return;

    const passesHtml = tickets.length ? `
      <div class="passes-grid">
        ${tickets.map((t) => {
          const eventDate = new Date(t.event_date);
          const dateStr = eventDate.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
          const timeStr = eventDate.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
          return `
            <article class="ticket-pass ${esc(t.status)}">
              <div class="ticket-top">
                <div class="ticket-top-row">
                  <span class="mono" style="font-size:0.72rem;letter-spacing:0.12em;color:var(--accent);font-weight:700;">ADMIT ONE • HEADLINE NIGHT</span>
                  ${statusBadge(t.status)}
                </div>
                <h2 class="ticket-event-name">${esc(t.event_title)}</h2>
                <div class="muted" style="font-size:0.82rem;margin-top:0.2rem;">${esc(t.venue)}</div>
                <div class="ticket-meta">
                  <div>
                    <div class="meta-label">Seat</div>
                    <div class="ticket-seat-num">#${t.seat_number}</div>
                  </div>
                  <div>
                    <div class="meta-label">Date</div>
                    <div style="font-weight:600;font-size:0.88rem;">${esc(dateStr)}</div>
                  </div>
                  <div>
                    <div class="meta-label">Showtime</div>
                    <div style="font-weight:600;font-size:0.88rem;">${esc(timeStr)}</div>
                  </div>
                </div>
              </div>
              <hr class="ticket-perforation" />
              <div class="ticket-bottom">
                <div class="qr-frame">
                  <img src="/api/tickets/${t.id}/qr.svg" alt="QR Code for ticket ${esc(t.ticket_code)}" width="116" height="116" />
                </div>
                <div style="min-width:0;flex:1;">
                  <div class="meta-label">Pass Code</div>
                  <div class="ticket-code-text">${esc(t.ticket_code)}</div>
                  <div class="muted" style="font-size:0.8rem;margin-top:0.35rem;">
                    ${esc(t.attendee_name)}${t.college_id ? ` • ${esc(t.college_id)}` : ''}
                  </div>
                  <div class="dim mono" style="font-size:0.7rem;margin-top:0.2rem;">
                    Paid ${formatINR(t.amount_paise)}${t.razorpay_payment_id ? ` • ${esc(t.razorpay_payment_id)}` : ''}
                  </div>
                  ${t.checked_in_at ? `<div style="color:#6ee7b7;font-size:0.76rem;margin-top:0.3rem;">Checked in ${esc(formatDateTime(t.checked_in_at))}</div>` : ''}
                  <div class="ticket-actions">
                    <button type="button" class="btn btn-secondary btn-sm" data-copy-token="${esc(t.qr_token)}">Copy QR Token</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-copy-code="${esc(t.ticket_code)}">Copy Code</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-print>Print Pass</button>
                  </div>
                </div>
              </div>
            </article>
          `;
        }).join('')}
      </div>
    ` : `
      <div class="card empty-state" style="padding:2.5rem 1.5rem;">
        <h3 style="margin:0 0 0.4rem;font-family:var(--font-display);color:var(--text);">No confirmed passes yet</h3>
        <p style="margin:0 0 1.2rem;font-size:0.9rem;">Reserve a seat and complete ₹199 checkout to generate your signed QR entry pass.</p>
        <a href="/" data-link class="btn btn-primary">Browse Available Seats</a>
      </div>
    `;

    const historyHtml = reservations.length ? `
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Code</th>
              <th>Seat</th>
              <th>Amount</th>
              <th>Status</th>
              <th>Payment / Refund</th>
              <th>Created</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${reservations.map((r) => `
              <tr>
                <td class="mono" style="font-weight:600;">${esc(r.code)}</td>
                <td class="mono">#${r.seat_number}</td>
                <td class="mono">${formatINR(r.amount_paise)}</td>
                <td>
                  ${statusBadge(r.status)}
                  ${r.status === 'held' ? `<div class="mono" style="font-size:0.72rem;color:var(--accent);margin-top:0.2rem;" data-exp="${r.expires_at}">--:--</div>` : ''}
                </td>
                <td>
                  ${r.latest_payment_status ? statusBadge(r.latest_payment_status) : '<span class="dim">—</span>'}
                  ${r.refund_id ? `<div class="mono dim" style="font-size:0.68rem;margin-top:0.18rem;">${esc(r.refund_id)}</div>` : ''}
                </td>
                <td class="muted" style="font-size:0.78rem;white-space:nowrap;">${esc(formatDateTime(r.created_at))}</td>
                <td>
                  ${r.status === 'held'
                    ? `<div style="display:flex;gap:0.4rem;">
                        <a href="/checkout/${r.id}" data-link class="btn btn-primary btn-sm">Pay</a>
                        <button type="button" class="btn btn-ghost btn-sm" data-release="${r.id}">Release</button>
                       </div>`
                    : r.ticket_code
                      ? `<span class="mono" style="font-size:0.75rem;color:#6ee7b7;">${esc(r.ticket_code)}</span>`
                      : `<span class="dim" style="font-size:0.76rem;">${esc(r.release_reason || '—')}</span>`
                  }
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    ` : `<p class="muted" style="font-size:0.88rem;">No reservation history yet.</p>`;

    container.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;align-items:end;justify-content:space-between;gap:1rem;margin-bottom:1.5rem;">
        <div>
          <h1 style="font-family:var(--font-display);margin:0;font-size:1.85rem;">My Digital Passes</h1>
          <p class="muted" style="margin:0.2rem 0 0;font-size:0.9rem;">Show your QR pass at the Main Amphitheatre entrance for one-time instant check-in.</p>
        </div>
        <a href="/" data-link class="btn btn-secondary btn-sm no-print">← Back to Seat Map</a>
      </div>

      ${passesHtml}

      <section style="margin-top:2.2rem;" class="no-print">
        <h2 class="card-title" style="margin-bottom:0.85rem;">Reservation & Payment History</h2>
        ${historyHtml}
      </section>
    `;

    container.querySelectorAll('[data-copy-token]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(btn.dataset.copyToken).catch(() => {});
        toast('Signed QR token copied (great for testing the Gate Scanner).', 'ok');
      });
    });

    container.querySelectorAll('[data-copy-code]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await navigator.clipboard.writeText(btn.dataset.copyCode).catch(() => {});
        toast(`Ticket code ${btn.dataset.copyCode} copied.`, 'ok');
      });
    });

    container.querySelectorAll('[data-print]').forEach((btn) => {
      btn.addEventListener('click', () => window.print());
    });

    container.querySelectorAll('[data-release]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.release;
        const ok = await confirmDialog({
          title: 'Release seat hold?',
          message: 'This seat will be immediately returned to the available pool.',
          confirmText: 'Release Seat',
          danger: true,
        });
        if (!ok) return;
        try {
          await api(`/api/reservations/${id}/release`, { method: 'POST' });
          toast('Seat released.', 'info');
          await load();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });

    tickTimers();
  };

  const tickTimers = () => {
    const els = container.querySelectorAll('[data-exp]');
    let needsReload = false;
    els.forEach((el) => {
      const rem = Number(el.dataset.exp) - serverNow();
      el.textContent = formatCountdown(rem);
      if (rem <= 0) needsReload = true;
    });
    if (needsReload) load();
  };

  const load = async () => {
    container.innerHTML = `<div class="loading-state"><div class="spinner"></div><p>Loading your passes…</p></div>`;
    try {
      const [tRes, rRes] = await Promise.all([
        api('/api/tickets/mine'),
        api('/api/reservations/mine'),
      ]);
      tickets = tRes.tickets || [];
      reservations = rRes.reservations || [];
      paint();
    } catch (err) {
      container.innerHTML = `<div class="alert-box danger">${esc(err.message)}</div>`;
    }
  };

  load();
  timer = setInterval(tickTimers, 1000);

  return {
    destroy() {
      destroyed = true;
      if (timer) clearInterval(timer);
    },
  };
}
