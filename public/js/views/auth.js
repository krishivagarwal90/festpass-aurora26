import { api, esc, toast } from '../api.js';

export function renderAuthView(container, ctx, initialTab = 'login') {
  let tab = initialTab === 'register' ? 'register' : 'login';

  const paint = () => {
    container.innerHTML = `
      <div class="auth-wrap">
        <div class="card">
          <div style="text-align:center;margin-bottom:1.2rem;">
            <h1 style="font-family:var(--font-display);margin:0 0 0.25rem;font-size:1.55rem;">
              ${tab === 'login' ? 'Welcome back' : 'Join AURORA ’26'}
            </h1>
            <p class="muted" style="margin:0;font-size:0.86rem;">
              ${tab === 'login' ? 'Sign in to reserve seats, access your QR passes, or manage check-ins.' : 'Create your attendee account to book headline night tickets.'}
            </p>
          </div>

          <div class="tab-bar" role="tablist">
            <button type="button" class="tab-btn ${tab === 'login' ? 'active' : ''}" role="tab" aria-selected="${tab === 'login'}" data-tab="login">Sign In</button>
            <button type="button" class="tab-btn ${tab === 'register' ? 'active' : ''}" role="tab" aria-selected="${tab === 'register'}" data-tab="register">Create Account</button>
          </div>

          <div id="auth-error" class="alert-box danger hidden" role="alert"></div>

          ${tab === 'login' ? `
            <form id="login-form" novalidate>
              <div class="field">
                <label for="login-email">Email address</label>
                <input id="login-email" name="email" type="email" class="input" autocomplete="email" required placeholder="you@college.edu" />
              </div>
              <div class="field">
                <label for="login-password">Password</label>
                <input id="login-password" name="password" type="password" class="input" autocomplete="current-password" required placeholder="••••••••" />
              </div>
              <button type="submit" class="btn btn-primary btn-block" id="auth-submit">Sign In</button>
            </form>

            <div class="demo-box">
              <div class="muted" style="font-size:0.76rem;text-transform:uppercase;letter-spacing:0.08em;font-weight:600;">Quick Demo Accounts</div>
              <div class="demo-creds">
                <button type="button" class="demo-chip" data-fill-email="student@aurora.edu" data-fill-pass="Student@2026">
                  <strong>Attendee</strong>
                  <span>student@aurora.edu</span>
                  <span>Student@2026</span>
                </button>
                <button type="button" class="demo-chip" data-fill-email="organizer@aurora.edu" data-fill-pass="Organizer@2026">
                  <strong>Organizer</strong>
                  <span>organizer@aurora.edu</span>
                  <span>Organizer@2026</span>
                </button>
              </div>
            </div>
          ` : `
            <form id="register-form" novalidate>
              <div class="field">
                <label for="reg-name">Full name</label>
                <input id="reg-name" name="name" type="text" class="input" autocomplete="name" required placeholder="Aarav Mehta" />
              </div>
              <div class="field">
                <label for="reg-email">College / Personal email</label>
                <input id="reg-email" name="email" type="email" class="input" autocomplete="email" required placeholder="aarav@college.edu" />
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.7rem;">
                <div class="field">
                  <label for="reg-phone">Phone (optional)</label>
                  <input id="reg-phone" name="phone" type="tel" class="input" autocomplete="tel" placeholder="+91 98765 43210" />
                </div>
                <div class="field">
                  <label for="reg-cid">College ID (optional)</label>
                  <input id="reg-cid" name="college_id" type="text" class="input" placeholder="CS26-1089" />
                </div>
              </div>
              <div class="field">
                <label for="reg-password">Password (min 8 chars)</label>
                <input id="reg-password" name="password" type="password" class="input" autocomplete="new-password" minlength="8" required placeholder="At least 8 characters" />
              </div>
              <button type="submit" class="btn btn-primary btn-block" id="auth-submit">Create Attendee Account</button>
            </form>
          `}
        </div>
      </div>
    `;

    container.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        tab = btn.dataset.tab;
        paint();
      });
    });

    container.querySelectorAll('[data-fill-email]').forEach((btn) => {
      btn.addEventListener('click', () => {
        container.querySelector('#login-email').value = btn.dataset.fillEmail;
        container.querySelector('#login-password').value = btn.dataset.fillPass;
        container.querySelector('#login-form').requestSubmit();
      });
    });

    const errBox = container.querySelector('#auth-error');
    const showError = (msg) => {
      errBox.textContent = msg;
      errBox.classList.remove('hidden');
    };

    const form = container.querySelector(tab === 'login' ? '#login-form' : '#register-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errBox.classList.add('hidden');
      const submitBtn = container.querySelector('#auth-submit');
      submitBtn.disabled = true;
      const fd = new FormData(form);
      const body = Object.fromEntries(fd.entries());
      try {
        const res = await api(tab === 'login' ? '/api/auth/login' : '/api/auth/register', {
          method: 'POST',
          body,
        });
        await ctx.setUser(res.user);
        toast(`Signed in as ${res.user.name}.`, 'ok');
        if (res.user.role === 'organizer' && tab === 'login') {
          ctx.navigate('/organizer');
        } else {
          ctx.navigate('/');
        }
      } catch (err) {
        showError(err.message);
        submitBtn.disabled = false;
      }
    });
  };

  paint();
  return { destroy() {} };
}
