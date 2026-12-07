# Lyrian Stripe

> ⚠️ **Not production ready** — actively in development.

Delegate your entire Stripe billing layer to one service. Register your plans, drop in your Stripe keys — encrypted at rest with AES-256-GCM — and Lyrian handles checkout, webhooks, subscription lifecycle, cron jobs, and the billing portal UI across as many SaaS apps as you need.

> **Roadmap:** a management UI for registering apps, managing plans, and monitoring subscriptions without touching the CLI or CI workflows.

## Example app

The `example-app/` directory contains a full TodoApp demo that integrates with Lyrian. It lets new users pick a billing type at registration (flat-rate subscription or pay-as-you-go), then exercises the full flow — checkout, portal, plan switching, and cancellation.

| Register                                            | Subscription                                                                      | Settings                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [![Register](docs/todo-app.png)](docs/todo-app.png) | [![Lyrian Stripe Portal](docs/subscription-page.png)](docs/subscription-page.png) | [![Settings](docs/settings-page.png)](docs/settings-page.png) |

**[Try the live demo →](https://lyrian-example-app-494926016713.us-central1.run.app/login)**

> The demo runs on Stripe test mode. Use card `4242 4242 4242 4242` with any future expiry and any CVC to simulate a successful payment. See [Stripe test cards](#stripe-test-cards) for decline scenarios.

## What it does

- **Multi-app** — one deployment serves multiple SaaS products; each app has isolated Stripe credentials, plans, and email config
- **Billing models** — flat-rate, free-tier (hard cap), pay-as-you-go (metered), and volume pricing; mix and match per app
- **Checkout** — creates Stripe Checkout sessions, handles success/decline redirects, detects duplicate cards
- **Webhooks** — per-app endpoint (`/api/billing/webhook/:appId`); verifies signatures, updates subscription records
- **Portal UI** — hosted billing portal for end users (upgrade, cancel, invoice history)
- **Subscription status API** — your SaaS backend polls one endpoint to gate features
- **Cron jobs** — scheduled downgrade of expired subscriptions; runs on Cloud Scheduler
- **Encrypted credentials** — Stripe keys are AES-256-GCM encrypted at rest; decrypted only at the point of use
- **Transactional email** — per-app Resend key for subscription confirmation emails

## Registering an app

Everything is driven by a plans JSON file and the `register-app.yml` workflow (or `scripts/create-app.ts` locally).

**1. Create your plans file**

```json
[
  {
    "planKey": "basic",
    "name": "Basic",
    "description": "For individuals",
    "price": 1000,
    "billingType": "flat_rate",
    "stripeProductId": "prod_xxx",
    "stripePriceId": "price_xxx"
  },
  {
    "planKey": "paygo",
    "name": "Pay as you go",
    "description": "$0.04 per unit",
    "price": 0,
    "billingType": "metered",
    "unitAmount": 4,
    "stripeMeterEventName": "your_event_name",
    "stripeProductId": "prod_xxx",
    "stripePriceId": "price_xxx"
  }
]
```

See `scripts/example-plans.json` for a full template with all supported fields.

**2. Store the app's credentials in GCP Secret Manager, then trigger `register-app.yml`** — provide `plans_file`, the Secret Manager _names_ holding the credentials (`stripe_secret_key_secret`, `stripe_publishable_key_secret`, `stripe_webhook_secret_secret`, and optionally `resend_api_key_secret` / `saas_jwt_secret_secret`), and optionally `from_email`. Raw credentials are never passed as workflow inputs (inputs are visible in the run's event payload and logs). The workflow reads them from Secret Manager, masks them, and AES-256-GCM encrypts them before writing to the DB; the plans file is automatically deleted from the repo after registration.

**3. Register the webhook** in your Stripe dashboard:

```
POST https://your-billing-app.com/api/billing/webhook/<app-id>
```

**4. Point your SaaS at the portal** — generate a short-lived JWT and redirect users to `/api/billing/portal?token=<jwt>`.

```typescript
import jwt from "jsonwebtoken";

export function getBillingPortalUrl(userId: string) {
  const token = jwt.sign({ iss: "your-app-id", sub: userId }, process.env.SAAS_JWT_SECRET!, { expiresIn: "5m" });
  return `${process.env.BILLING_APP_URL}/api/billing/portal?token=${token}`;
}
```

**5. Gate features** by calling the status endpoint from your backend:

```bash
GET /api/subscription/status?appId=<app-id>&externalUserId=<user-id>
x-api-key: <your-api-key>
```

## Billing models

| `billingType`                     | How it works                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| `flat_rate`                       | Fixed monthly charge                                                                |
| `flat_rate` + `freeUnitsPerMonth` | Free tier with a hard usage cap; returns `allowed: false` at the limit              |
| `metered`                         | No monthly fee — each unit fires a Stripe Billing Meter event, billed at period end |
| `volume`                          | Like metered with a committed minimum and lower per-unit rate                       |

Plans can be updated at any time by re-running `register-app.yml` with a new plans file. Plans not present in the new file are deactivated automatically.

## Custom domains (optional)

By default your app's portal is served from the Cloud Run URL (e.g. `https://lyrian-stripe-prod-xxx.run.app/api/billing/portal`). For a branded, per-tenant billing URL like `https://billing.yoursaas.com`, opt in during registration.

**1. Pass `custom_domain` when registering the app**

In `register-app.yml`, supply the fully-qualified hostname you want to serve billing from:

```
custom_domain: billing.yoursaas.com
```

The workflow persists it to `App.customDomain` (unique per app) and runs:

```bash
gcloud run domain-mappings create \
  --service lyrian-stripe-prod \
  --domain billing.yoursaas.com \
  --region <region>
```

It then prints the DNS records Google Cloud Run expects.

**2. Add the DNS record at your registrar**

For a subdomain, add a `CNAME` at your DNS provider (Namecheap, Cloudflare DNS-only, Route 53, etc.):

```
billing.yoursaas.com  CNAME  ghs.googlehosted.com.
```

For an apex domain, use the `A`/`AAAA` records printed by the `domain-mappings describe` step.

Google Cloud Run auto-provisions a managed TLS certificate once DNS propagates (usually within minutes; can take up to 24h for apex domains).

**3. Verify**

```bash
curl -I https://billing.yoursaas.com/api/billing/portal
# HTTP/2 400  ← reached the app (missing token is expected)
```

**4. Point your SaaS at the branded URL**

Set `BILLING_APP_URL=https://billing.yoursaas.com` in your SaaS env. Everything else works unchanged.

### How request routing works

- **Edge middleware** (`middleware.ts`) reads the incoming `Host` header and forwards it as `x-request-hostname` to downstream handlers. It runs on the Edge runtime and does **no** DB access.
- **Portal route** (`/api/billing/portal`) resolves the hostname to an app via `App.customDomain` lookup. If a match is found, it enforces that the JWT's `iss` claim matches that app's ID — preventing a JWT signed for App A from being redeemed on App B's branded domain.
- **Raw Cloud Run URLs** (`*.run.app`) and `localhost` bypass domain resolution entirely and rely solely on `iss` for app selection. Existing tenants without a custom domain keep working.
- **All other API routes** (`/api/subscription/*`, `/api/billing/checkout`, `/api/usage/*`, webhooks) are keyed by API key or Stripe signature and are unaffected by the domain.

### Security notes

- `App.customDomain` is `@unique` — the same hostname cannot be claimed by two tenants.
- The JWT `iss` → host binding is enforced server-side; a stolen token from a shared user session cannot be replayed against another tenant's branded portal.
- The Cloud Run domain-mapping process verifies domain ownership via DNS — the workflow will fail loudly if the requesting GCP project does not own the domain.

## API reference

| Endpoint                      | Method | Auth             | Description                       |
| ----------------------------- | ------ | ---------------- | --------------------------------- |
| `/api/subscription/status`    | GET    | API Key          | Subscription status for a user    |
| `/api/billing/checkout`       | POST   | API Key          | Create a Stripe Checkout session  |
| `/api/billing/portal`         | GET    | JWT (query)      | Entry point for the hosted portal |
| `/api/billing/webhook/:appId` | POST   | Stripe signature | Webhook receiver                  |
| `/api/apps/:appId/plans`      | GET    | —                | Public plan listing for an app    |

### Check subscription status

Call this from your SaaS backend to gate features based on a user's active plan.

```typescript
// lib/billing.ts (in your SaaS app)

const DEFAULT_SUBSCRIPTION = { plan: "free_trial", status: "active" };

export async function getSubscriptionStatus(externalUserId: string) {
  if (!process.env.BILLING_APP_URL || !process.env.BILLING_APP_ID || !process.env.BILLING_API_KEY) {
    return DEFAULT_SUBSCRIPTION; // graceful fallback when billing isn't configured
  }

  const url = new URL(`${process.env.BILLING_APP_URL}/api/subscription/status`);
  url.searchParams.set("appId", process.env.BILLING_APP_ID);
  url.searchParams.set("externalUserId", externalUserId);

  const res = await fetch(url.toString(), {
    headers: { "x-api-key": process.env.BILLING_API_KEY },
  });

  if (!res.ok) return DEFAULT_SUBSCRIPTION;

  return res.json(); // { plan, status, currentPeriodEnd, cancelAtPeriodEnd, ... }
}
```

**Response shape:**

```json
{
  "plan": "basic",
  "status": "active",
  "currentPeriodEnd": "2026-07-09T00:00:00.000Z",
  "cancelAtPeriodEnd": false
}
```

`status` mirrors Stripe's subscription statuses: `active`, `past_due`, `trialing`, `canceled`, `unpaid`. A missing or expired subscription returns `{ plan: "free_trial", status: "active" }` by convention.

### Initiate checkout

Redirect a user to Stripe Checkout from your backend.

```typescript
const res = await fetch(`${process.env.BILLING_APP_URL}/api/billing/checkout`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "x-api-key": process.env.BILLING_API_KEY,
  },
  body: JSON.stringify({
    appId: process.env.BILLING_APP_ID,
    externalUserId: user.id,
    priceId: "price_xxx",      // Stripe Price ID for the selected plan
    email: user.email,
    returnUrl: "https://yourapp.com/settings", // where to land after checkout
  }),
});

const { url } = await res.json();
redirect(url); // Stripe-hosted checkout page
```

### Open the billing portal

Generate a short-lived JWT and redirect the user. The billing service verifies it, creates a session, and shows the portal UI (upgrade, cancel, invoices).

```typescript
import jwt from "jsonwebtoken";

export function getBillingPortalUrl(userId: string) {
  const token = jwt.sign(
    { iss: process.env.BILLING_APP_ID, sub: userId },
    process.env.SAAS_JWT_SECRET!,
    { expiresIn: "5m" }
  );
  return `${process.env.BILLING_APP_URL}/api/billing/portal?token=${token}`;
}
```

### Report usage (metered plans)

For pay-as-you-go plans, report a unit of usage after each billable action.

```typescript
await fetch(`${process.env.BILLING_APP_URL}/api/usage/report`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "x-api-key": process.env.BILLING_API_KEY,
  },
  body: JSON.stringify({
    appId: process.env.BILLING_APP_ID,
    externalUserId: user.id,
    quantity: 1,
  }),
});
// Response: { allowed: true, usage: 42 }
// If the user hits a free-tier cap: { allowed: false, usage: 500, limit: 500 }
```

## Environment variables

| Variable                | Required | Description                                                                                                                            |
| ----------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`          | ✅       | PostgreSQL connection string                                                                                                           |
| `CRON_SECRET`           | ✅       | Secret for cron job requests                                                                                                           |
| `FIELD_ENCRYPTION_KEY`  | ✅       | 64-hex-char key for AES-256-GCM credential encryption                                                                                  |
| `SAAS_JWT_SECRET`       | Optional | Shared fallback JWT secret, accepted only for apps listed in `SHARED_JWT_SECRET_APP_IDS`, and for local dev tooling (`mock-login`, `create-portal`) |
| `SHARED_JWT_SECRET_APP_IDS` | Optional | Space-separated app IDs (existing apps without a per-app `jwtSecret`) allowed to use `SAAS_JWT_SECRET`. Empty = none. Set per environment via the GitHub `vars.SHARED_JWT_SECRET_APP_IDS` variable |
| `E2E_SETUP_SECRET`      | Optional | Required `x-e2e-secret` header value for `/api/dev/e2e-*` (only active with `ENABLE_E2E_SHORTCUTS=true`) |
| `STRIPE_SECRET_KEY`     | Optional | Global fallback if app has no per-app key                                                                                              |
| `STRIPE_WEBHOOK_SECRET` | Optional | Global fallback webhook secret                                                                                                         |
| `RESEND_API_KEY`        | Optional | Global fallback email key                                                                                                              |

## Stripe test cards

Use these in the Stripe Checkout form when testing. Any future expiry date and any 3-digit CVC work.

| Card number           | Scenario                             |
| --------------------- | ------------------------------------ |
| `4242 4242 4242 4242` | Successful payment                   |
| `4000 0025 0000 3155` | Requires 3D Secure authentication    |
| `4000 0000 0000 9995` | Always declined (insufficient funds) |
| `4100 0000 0000 0019` | Always declined (fraudulent)         |
| `4000 0000 0000 0069` | Always declined (expired card)       |

Full list: [stripe.com/docs/testing#cards](https://stripe.com/docs/testing#cards)

## Development

```bash
yarn install
npx prisma migrate dev
yarn dev
```
