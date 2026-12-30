# FestPass — AURORA '26 Headline Night Ticketing Platform

A reliable, concurrency-safe full-stack web application built for a college fest's **100-seat headline event (₹199/ticket)** — handling everything from authentication and real-time seat locking to **Razorpay Test Mode** payment verification, idempotent webhooks, tamper-evident QR pass generation, abandoned hold reclamation, and atomic venue check-in.

---

## Key Features

- **Role-Based Authentication**: `attendee` and `organizer` roles using `scrypt` password hashing (random 16-byte salt + `crypto.timingSafeEqual`) and DB-backed opaque `HttpOnly; SameSite=Lax` sessions (instant logout revocation).
- **Live Event & 100-Seat Map**: Real-time availability counters (`available`, `held`, `confirmed`, `checked_in`) and an interactive 10×10 auditorium grid pushed over **Server-Sent Events (SSE)**.
- **Zero-Overbooking Seat Reservation**: Atomic `BEGIN IMMEDIATE` SQLite transactions + partial unique indexes (`WHERE status IN ('held', 'confirmed')`) lock seats for a **5-minute hold window (300s)** with server-synced countdown timers.
- **Razorpay Test Mode & Resilience**:
  - Server-authoritative orders (`19900` paise / ₹199 INR).
  - Constant-time HMAC-SHA256 verification for both Checkout callbacks (`order_id|payment_id`) and Webhooks (`X-Razorpay-Signature` on raw body).
  - Cross-verification against Razorpay Payments API when live test keys are configured.
  - Built-in **Sandbox Simulation Mode** (when `RAZORPAY_KEY_ID` is blank) running the exact same cryptographic signing, webhook, idempotency, and auto-refund pipelines out of the box.
- **Tamper-Evident QR Passes**: Pure-JS ISO/IEC 18004 QR Code encoder (zero dependencies, EC Level M, SVG rendering) encoding HMAC-SHA256 signed tokens (`FP1.<ticketId>.<nonce>.<sig>`).
- **Atomic Gate Check-In**: Conditional `UPDATE` prevents screenshot reuse and simultaneous double-entry across multiple venue gates. Supports native browser camera scanning (`BarcodeDetector` API) and manual code/token lookup with full audit logging.
- **Organizer Command Center**: Live KPIs, interactive seat holder inspector, event booking pause/close toggle, filterable transaction ledger, manual order reconciliation, one-click refunds, formula-injection-safe CSV export, hold sweeper, and security scan test vectors.

---

## Quick Start (Local)

**Prerequisite:** Node.js `>= 22.5` (uses built-in `node:sqlite`, `node:crypto`, `node:http`, `node:test` — **zero `npm install` dependencies required**).

```bash
# 1. Clone and enter project directory
git clone <your-repo-url>
cd festpass

# 2. Configure environment variables
cp .env.example .env

# 3. Start the server (auto-creates & seeds SQLite database)
npm start
```

Open `http://localhost:3000`.

### Default Seeded Accounts
| Role | Email | Password |
|------|-------|----------|
| **Organizer** | `organizer@aurora.edu` | `Organizer@2026` |
| **Attendee** | `student@aurora.edu` | `Student@2026` |

*(Override organizer credentials via `ORGANIZER_EMAIL` and `ORGANIZER_PASSWORD` in `.env`.)*

---

## Enabling Real Razorpay Test Mode

Leave `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` blank to test in **Sandbox Simulation Mode** immediately. To connect real Razorpay Test Mode:

1. Create Test API keys in the [Razorpay Dashboard](https://dashboard.razorpay.com/app/keys).
2. Set these in `.env`:
   ```env
   RAZORPAY_KEY_ID=rzp_test_xxxxxxxxxxxxx
   RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxx
   RAZORPAY_WEBHOOK_SECRET=your_webhook_secret
   ```
3. Configure a webhook pointing to `https://<your-domain>/api/webhooks/razorpay` subscribed to:
   - `payment.captured`
   - `order.paid`
   - `payment.failed`
4. Restart the server — the top banner automatically switches to **Razorpay Test Mode Connected** and loads `checkout.razorpay.com`.

---

## Running Automated Tests

```bash
# Full suite (QR structural invariants + API/RBAC/webhook/payment/check-in + concurrency stress)
npm test

# Standalone concurrency stress test (150 simultaneous buyers for 100 seats + 20 simultaneous gate scans)
npm run test:concurrency
```

---

## Technical Decisions & Trade-Offs

| Decision | Choice | Why & Trade-Offs |
|----------|--------|------------------|
| **Database & Locking** | SQLite (WAL mode) + `BEGIN IMMEDIATE` + partial unique indexes | `BEGIN IMMEDIATE` serializes write locks at transaction start, making overbooking and double check-in mathematically impossible on a single node without external Redis locks. For multi-region horizontal scaling, migrate schema directly to PostgreSQL using `SELECT ... FOR UPDATE` or serializable transactions with the exact same partial unique index invariants. |
| **Runtime** | Zero-dependency Node.js 24 (`node:sqlite`, `node:http`, `node:crypto`, `node:test`) | Instant cold start, zero supply-chain bloat, zero native C++ addon build issues, and minimal container image size. Trade-off: custom lightweight router & static server instead of Express. |
| **Sessions** | Opaque 256-bit DB-backed tokens (SHA-256 hashed) in `HttpOnly; SameSite=Lax` cookie | Instant server-side revocation on logout and zero JWT secret-confusion risk. |
| **QR Codes** | Pure-JS ISO/IEC 18004 encoder (EC Level M) + HMAC-SHA256 signed payload | Works 100% offline with crisp resolution-independent SVG output. Signature rejects tampered tokens *before* querying the DB; DB check enforces revocation & one-time use. |
| **Real-Time Updates** | Server-Sent Events (SSE) | Unidirectional server → client seat pushes require zero WebSocket upgrade complexity and survive standard HTTP proxies cleanly. |
| **Pricing & Fairness** | Server-side ₹199 (`19900` paise), max 1 active hold, max `2` tickets/user (configurable) | Prevents client price tampering and seat hoarding during flash sales. |

---

## Identified Edge Cases & How Each Is Handled

1. **Simultaneous clicks on the last seat (or same seat)**: Serialized by SQLite `BEGIN IMMEDIATE` + unique partial index `idx_reservations_active_seat` on `(event_id, seat_number) WHERE status IN ('held', 'confirmed')`. Exactly 1 succeeds; others receive `409`.
2. **Abandoned checkouts / closed browser tabs**: Dual protection — background sweeper runs every `5s`, AND every capacity read/reservation lazily expires overdue holds inside the same write lock (`expires_at <= now`).
3. **Client clock skew manipulating the 5-minute timer**: Server returns authoritative `server_now` on API/SSE responses; frontend computes offset (`server_now - Date.now()`) and server always enforces `expires_at`.
4. **Payment succeeds but user loses internet / closes tab**: Signed Razorpay `payment.captured` / `order.paid` webhook finalizes the reservation and generates the QR pass idempotently.
5. **Duplicate webhook delivery or double-clicked verify button**: Enforced via unique `payment_events.event_key` AND unique `payments.razorpay_payment_id` — second delivery returns `ignored_duplicate_event` / `ALREADY_PROCESSED` with zero extra tickets.
6. **Late captured payment after 5-minute hold expiry**:
   - **If capacity remains (`< 100`)**: Fairly honors payment by re-claiming the original seat (or next free seat if taken) and issuing a ticket (`LATE_PAYMENT_RECOVERED` / `LATE_PAYMENT_RECOVERED_REASSIGNED`).
   - **If sold out (`100/100`)**: Never overbooks! Marks `expired_refunded`, triggers automatic Razorpay refund outside the DB lock, and surfaces an alert in the Organizer Reconciliation Queue.
7. **Duplicate payment for an already-confirmed booking**: Detects `reservation.status === 'confirmed'` with a different `razorpay_payment_id`; flags `duplicate_captured` and triggers automatic refund without issuing a second ticket.
8. **Tampered payment amount / currency mismatch**: Rejects any captured payment where `amount !== 19900` or `currency !== 'INR'`; quarantines as `amount_mismatch` and queues auto-refund.
9. **Tampered or forged QR code**: HMAC-SHA256 verification (`timingSafeEqual`) rejects forged payloads immediately with `INVALID_SIGNATURE` and logs the security event.
10. **Screenshot sharing / simultaneous two-gate entry**: Atomic conditional `UPDATE tickets SET status = 'used', checked_in_at = ? WHERE id = ? AND status = 'active' AND checked_in_at IS NULL`. Strictly 1 gate succeeds; the other receives `ALREADY_USED` with the first scan's timestamp and staff member.
11. **Refunded / revoked ticket presented at gate**: Returns `REVOKED` and denies entry.
12. **CSV formula injection in organizer exports**: Leading `=`, `+`, `-`, `@`, `\t`, `\r` characters are prefixed with `'` before RFC-4180 quoting.

---

## Deployment

### Option 1: Render (Persistent SQLite Disk)
A ready-to-use [`render.yaml`](./render.yaml) blueprint is included with a persistent disk mounted at `/var/data` for SQLite durability. Connect your GitHub repo to Render → **New Blueprint Instance** → add your `RAZORPAY_*` and `ORGANIZER_PASSWORD` secrets.

### Option 2: Docker
```bash
docker build -t festpass .
docker run -d -p 3000:3000 \
  -v festpass_data:/app/data \
  -e NODE_ENV=production \
  -e SESSION_SECRET=$(openssl rand -hex 32) \
  -e TICKET_SIGNING_SECRET=$(openssl rand -hex 32) \
  -e ORGANIZER_PASSWORD='StrongPasswordHere!' \
  -e RAZORPAY_KEY_ID='rzp_test_...' \
  -e RAZORPAY_KEY_SECRET='...' \
  -e RAZORPAY_WEBHOOK_SECRET='...' \
  festpass
```

---

## Repository Structure

```
festpass/
├── src/
│   ├── config.js               # Env parser & Razorpay live/sandbox mode detection
│   ├── db.js                   # node:sqlite WAL schema, partial indexes, seed, BEGIN IMMEDIATE helper
│   ├── crypto.js               # scrypt password hashing, HMAC-SHA256 tokens & QR signatures
│   ├── razorpay.js             # Razorpay REST API client + HMAC verification + sandbox helpers
│   ├── qr.js                   # Pure-JS ISO/IEC 18004 QR encoder -> SVG
│   ├── sse.js                  # Server-Sent Events hub
│   ├── middleware.js           # Security headers, CSP, rate limiter, sessions, RBAC
│   ├── services/
│   │   ├── bookingService.js   # Atomic seat hold, availability snapshot, expiry sweeper
│   │   ├── paymentService.js   # Orders, verify, idempotent webhooks, late recovery, auto-refund
│   │   └── ticketService.js    # Signed QR issuance, anti-reuse check-in, revocation
│   ├── routes/api.js           # REST API & SSE endpoints
│   └── server.js               # HTTP server, static file server, background sweeper
├── public/
│   ├── index.html
│   ├── css/styles.css
│   └── js/
│       ├── api.js
│       ├── app.js
│       └── views/{event,auth,checkout,tickets,organizer}.js
├── tests/
│   ├── qr.test.js
│   ├── api.test.js
│   └── concurrency.test.js
├── Dockerfile
├── render.yaml
├── .env.example
└── package.json
```
