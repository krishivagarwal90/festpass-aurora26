import { api, esc, toast, syncServerClock } from './api.js';
import { renderEventView } from './views/event.js';
import { renderAuthView } from './views/auth.js';
import { renderCheckoutView } from './views/checkout.js';
import { renderTicketsView } from './views/tickets.js';
import { renderOrganizerView } from './views/organizer.js';

const appEl = document.getElementById('app');
const authSlot = document.getElementById('auth-slot');
const navTickets = document.getElementById('nav-tickets');
const navOrganizer = document.getElementById('nav-organizer');
const modeBanner = document.getElementById('mode-banner');
const livePillText = document.getElementById('live-pill-text');
const liveDot = document.querySelector('#live-pill .pulse-dot');

let currentView = null;
let eventSource = null;

const state = {
  user: null,
  appConfig: null,
  snapshot: null,
};

const ctx = {
  get user() { return state.user; },
  get appConfig() { return state.appConfig; },
  get snapshot() { return state.snapshot; },
  navigate(path) {
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
    route();
  },
  async setUser(user) {
    state.user = user;
    renderTopbar();
    reconnectStream();
  },
  async refreshSnapshot() {
    const snap = await api('/api/event');
    state.snapshot = snap;
    updateLivePill(snap.stats);
    return snap;
  },
};

function updateLivePill(stats) {
  if (!stats) return;
  if (stats.available === 0) {
    livePillText.textContent = `SOLD OUT • 0/${stats.capacity}`;
    liveDot?.classList.add('sold-out');
  } else {
    livePillText.textContent = `${stats.available} left • ${stats.held} held`;
    liveDot?.classList.remove('sold-out');
  }
}

function renderModeBanner() {
  if (!state.appConfig) return;
  modeBanner.classList.remove('hidden', 'live');
  if (state.appConfig.razorpay_live) {
    modeBanner.classList.add('live');
    modeBanner.innerHTML = '<strong>Razorpay Test Mode Connected</strong> — Real Test API orders, HMAC verification &amp; webhooks active (no real money charged).';
  } else {
    modeBanner.innerHTML = '<strong>Sandbox Simulation Mode</strong> — Add <code>RAZORPAY_KEY_ID</code> &amp; <code>RAZORPAY_KEY_SECRET</code> in <code>.env</code> for live Razorpay Test Checkout. Full HMAC, webhook &amp; refund pipelines run identically here.';
  }
}

function renderTopbar() {
  const path = window.location.pathname;
  document.querySelectorAll('.nav-link').forEach((a) => {
    const nav = a.dataset.nav;
    const isActive =
      (nav === 'event' && path === '/') ||
      (nav === 'tickets' && path.startsWith('/tickets')) ||
      (nav === 'organizer' && path.startsWith('/organizer'));
    a.classList.toggle('active', isActive);
  });

  if (state.user) {
    navTickets.classList.remove('hidden');
    navOrganizer.classList.toggle('hidden', state.user.role !== 'organizer');
    authSlot.innerHTML = `
      <div class="user-menu">
        <span class="user-badge">
          <span>${esc(state.user.name.split(' ')[0])}</span>
          <span class="user-role-tag ${esc(state.user.role)}">${esc(state.user.role)}</span>
        </span>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-logout">Sign Out</button>
      </div>
    `;
    authSlot.querySelector('#btn-logout').onclick = async () => {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      state.user = null;
      renderTopbar();
      reconnectStream();
      toast('Signed out.', 'info');
      ctx.navigate('/');
    };
  } else {
    navTickets.classList.add('hidden');
    navOrganizer.classList.add('hidden');
    authSlot.innerHTML = `
      <a href="/login" data-link class="btn btn-primary btn-sm">Sign In</a>
    `;
  }
}

function reconnectStream() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  try {
    eventSource = new EventSource('/api/events/stream');
    eventSource.addEventListener('availability', (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.server_now) syncServerClock(data.server_now);
        // Merge public seat counts cleanly without dropping user-specific highlights if already loaded
        if (state.snapshot) {
          state.snapshot = {
            ...state.snapshot,
            server_now: data.server_now,
            stats: data.stats,
            seats: data.seats.map((s) => {
              const prev = state.snapshot.seats?.find((p) => p.number === s.number);
              if (state.user && prev && prev.status === 'mine_held' && s.status === 'held') return prev;
              if (state.user && prev && prev.status === 'mine_confirmed' && s.status === 'confirmed') return prev;
              return s;
            }),
            event: data.event || state.snapshot.event,
          };
        } else {
          state.snapshot = data;
        }
        updateLivePill(data.stats);
        currentView?.onSnapshot?.(state.snapshot);
      } catch { /* ignore malformed SSE */ }
    });
    eventSource.onerror = () => {
      livePillText.textContent = state.snapshot?.stats
        ? `${state.snapshot.stats.available} left`
        : 'Reconnecting…';
    };
  } catch { /* SSE unavailable fallback */ }
}

function route() {
  if (currentView?.destroy) {
    currentView.destroy();
    currentView = null;
  }

  const path = window.location.pathname;
  renderTopbar();
  window.scrollTo({ top: 0, behavior: 'instant' });

  if (path === '/login') {
    currentView = renderAuthView(appEl, ctx, 'login');
    return;
  }
  if (path === '/register') {
    currentView = renderAuthView(appEl, ctx, 'register');
    return;
  }

  const checkoutMatch = path.match(/^\/checkout\/(\d+)$/);
  if (checkoutMatch) {
    if (!state.user) {
      toast('Please sign in to access your checkout.', 'info');
      return ctx.navigate('/login');
    }
    currentView = renderCheckoutView(appEl, ctx, Number.parseInt(checkoutMatch[1], 10));
    return;
  }

  if (path === '/tickets') {
    if (!state.user) {
      toast('Please sign in to view your passes.', 'info');
      return ctx.navigate('/login');
    }
    currentView = renderTicketsView(appEl, ctx);
    return;
  }

  if (path === '/organizer') {
    if (!state.user) {
      toast('Please sign in with an organizer account.', 'info');
      return ctx.navigate('/login');
    }
    if (state.user.role !== 'organizer') {
      appEl.innerHTML = `
        <div class="card empty-state" style="max-width:480px;margin:2rem auto;">
          <h2 style="font-family:var(--font-display);margin:0 0 0.5rem;">Organizer Access Required</h2>
          <p class="muted">You are signed in as an attendee (${esc(state.user.email)}). Please sign in with an organizer account to access the console.</p>
          <a href="/" data-link class="btn btn-primary" style="margin-top:1rem;">Back to Event</a>
        </div>
      `;
      return;
    }
    currentView = renderOrganizerView(appEl, ctx);
    return;
  }

  currentView = renderEventView(appEl, ctx);
}

// Intercept internal SPA navigation clicks
document.addEventListener('click', (e) => {
  const link = e.target.closest('a[data-link]');
  if (!link) return;
  const href = link.getAttribute('href');
  if (!href || href.startsWith('http') || link.hasAttribute('download')) return;
  e.preventDefault();
  ctx.navigate(href);
});

window.addEventListener('popstate', route);

// Bootstrap app
(async function bootstrap() {
  try {
    const [cfg, me, snap] = await Promise.all([
      api('/api/config'),
      api('/api/auth/me'),
      api('/api/event'),
    ]);
    state.appConfig = cfg;
    state.user = me.user;
    state.snapshot = snap;
    renderModeBanner();
    updateLivePill(snap.stats);
    renderTopbar();
    reconnectStream();
    route();
  } catch (err) {
    appEl.innerHTML = `<div class="alert-box danger">Failed to load FestPass: ${esc(err.message)}</div>`;
  }
})();
