# Vercel (Hosting & Functions)

**Deploy your frontend (and optionally serverless functions) to Vercel. Works with any backend (Firebase, Supabase, or both).**

---

## Architecture

Vercel serves your built Vite or Next.js app on a global CDN. It can also run **Vercel Functions** (serverless API routes).

**Vercel as hosting only** (backend elsewhere):
- **Firebase** - Cloud Functions + Firestore + Auth + Storage
- **Supabase** - Edge Functions + PostgreSQL + Auth + Storage

**Vercel as hosting + functions** (alongside a backend):
- Vercel Functions handle API routes (`/api/*`)
- Combine with Firebase/Supabase for auth + database

The framework scaffolds `vercel.json` with rewrites; Vercel functions are scaffolded in `functions/src/api/` (see Vercel Functions below). HTTP response headers (CSP, security, caching) come from the core header policy: Vite apps get them written into `vercel.json` at dev/build start, Next apps serve them from next.config `headers()`. App deltas go in `appConfig.headers` (core guideline APP_CONFIG, section 4). Vite's CSP is `script-src 'self'` (no inline scripts); an app's inline script is allowed by hash in `appConfig.headers.csp`.

---

## Step 1: Create Vercel Project

1. Create a [Vercel](https://vercel.com) account
2. Import your Git repo from the Vercel Dashboard
3. Set the **Root Directory** to `apps/<your-app>` (or leave blank if monorepo auto-detected)
4. Set **Framework Preset** to Vite (or Next.js if using Next)

---

## Step 2: Add Credentials

**Secret (shared across apps):** add to `.dndev.secrets` at project root:

```env
VERCEL_TOKEN=your_vercel_token
```

**Per-app (public):** add to `apps/<your-app>/.env`:

```env
VERCEL_PROJECT_ID=your_project_id
```

**Team/Pro accounts only** - add to `apps/<your-app>/.env`:

```env
VERCEL_ORG_ID=your_team_id
```

> **Hobby/free accounts: Do NOT set `VERCEL_ORG_ID`.** Setting it on a hobby account causes 403 Forbidden errors. If you're unsure, run `dndev setup` - it detects your account type automatically.

**Where to find them:**

| Variable | Where | File | Required? |
|----------|-------|------|-----------|
| `VERCEL_TOKEN` | [vercel.com/account/tokens](https://vercel.com/account/tokens) - scope to your team | `.dndev.secrets` | Always |
| `VERCEL_PROJECT_ID` | Vercel Dashboard > Your Project > Settings > General > **Project ID** | `apps/<app>/.env` | Always |
| `VERCEL_ORG_ID` | Vercel Dashboard > Settings > General > **Team ID** | `apps/<app>/.env` | Team/Pro only |

That's it. No interactive prompts. Run `dndev setup` to validate everything.

---

## Step 3: Set App Environment Variables

In **Vercel Dashboard > Project > Settings > Environment Variables**, add your app's env vars:

**If using Firebase:**
- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIREBASE_APP_ID`

**If using Supabase:**
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_PUBLIC_KEY`

**Common (all backends):**
- `VITE_STRIPE_PUBLISHABLE_KEY` (if using billing)

**Server-side (Vercel Functions only):**
- `STRIPE_SECRET_KEY` (if using billing)
- `SUPABASE_URL` (if using Supabase): caller tokens are verified locally against the project's published keys, no call to Auth
- `SUPABASE_SECRET_KEY` (if using Supabase): the service client, for the rate-limit counters and billing only (`SERVICE_CLIENT_MODULES`)

For Next.js apps, replace the `VITE_` prefix with `NEXT_PUBLIC_` (same var names, different prefix).

---

## Step 4: Deploy

```bash
dndev deploy
```

That's it. The CLI reads your credentials from `.dndev.secrets` and `.env` and deploys to production.

**Option B - Git push (auto-deploy)**

If your repo is connected to Vercel, pushing to your branch auto-deploys:

```bash
git push origin main
```

---

## Vercel Functions (Optional)

The framework provides helpers for Vercel Functions via `@donotdev/functions/vercel`. Scaffolded apps (`--functions vercel`) put them in the `functions/` package: one file per function in `functions/src/api/<path>.ts`, default-exporting a `(req, res)` handler, served at `/api/<path>` (`src/api/auth/getCustomClaims.ts` → `/api/auth/getCustomClaims`). Files named `_*` are shared code, not functions.

**Build:** `dndev build <app>:func` runs `functions/build.mjs`, which calls `buildVercelFunctions()` from `@donotdev/core/functions`: each file is bundled (dependencies inlined) into the [Build Output API](https://vercel.com/docs/build-output-api/primitives#functions) function `functions/.vercel/output/functions/api/<path>.func` (`index.mjs` + `.vc-config.json`, Node.js 22, Vercel's `req`/`res` helpers on).

**Deploy:** `dndev deploy` uploads a prebuilt Build Output, so Vercel builds nothing: the root `api/` convention and the vercel.json `functions` key do not apply.
- Vercel-hosted frontend: frontend and functions are **one deployment** (`--scope frontend,functions`); `--scope frontend` or `functions` alone is refused, since a deployment replaces the whole site. Next.js: the functions join the local `vercel build` output; `--from-git` cannot carry them and fails.
- Frontend elsewhere (or none): `--scope functions` deploys them alone to the app's Vercel project (`VERCEL_PROJECT_ID` in the app `.env`).

### Custom Functions

```typescript
// functions/src/api/product-details.ts
import * as v from 'valibot';
import { createVercelBaseFunction } from '@donotdev/functions/vercel';

const schema = v.object({ productId: v.string() });

export default createVercelBaseFunction(
  'POST',
  schema,
  'get_product_details',
  async (req, res, data, { uid }) => {
    // data is validated, uid is the authenticated user
    const product = await getProduct(data.productId);
    return res.status(200).json(product);
  }
);
```

Auth, rate limiting, schema validation, and metrics - all included by default.

### Pre-built Endpoints

The framework ships ready-made API handlers, exported by name:

```typescript
// functions/src/api/auth/getCustomClaims.ts
export { getCustomClaims as default } from '@donotdev/functions/vercel';

// functions/src/api/auth/setCustomClaims.ts: only the listed keys are self-assignable
import { createSetCustomClaimsHandler } from '@donotdev/functions/vercel';
export default createSetCustomClaimsHandler({ allowedClaimKeys: ['theme'] });

// functions/src/api/billing/checkout.ts
import { createCheckoutSession } from '@donotdev/functions/vercel';
import { billingConfig } from '../../config/billing';
export default createCheckoutSession(billingConfig, { backend: 'firebase' });
```

Available: auth (`getCustomClaims`, `getUserAuthStatus`, `removeCustomClaims`, `createSetCustomClaimsHandler`), billing (`createCheckoutSession`, `createStripeWebhook`, `refreshSubscriptionStatus()`, `cancelSubscription`, `changePlan`, `createCustomerPortal`), OAuth (`exchangeToken()`; for admins of the app only: `checkGitHubAccess()`, `grantGitHubAccess()`, `revokeGitHubAccess`). Names written with `()` are factories (optional Valibot request schema). Claims that decide access (`role`, `subscription`, `tenant_id`, …) can be neither set nor removed by a user.

### Entity CRUD (`POST /api/crud`)

One route serves every CRUD operation of the app's entities, over Firestore, with the entities' own access rules:

```ts
// functions/src/api/crud.ts (or a Next.js app's pages/api/crud.ts)
import * as entities from 'entities';
import { createVercelCrudFunctions } from '@donotdev/functions/vercel/crud';

export default createVercelCrudFunctions(entities);
```

It runs the Firebase CRUD functions (`createCrudFunctions`): same access checks, validation, field visibility, idempotency, rate limits. It needs `firebase-functions` in the functions' dependencies. Supabase apps use the Supabase `crud` function instead.

| | |
|---|---|
| **Method** | `POST` |
| **Caller** | Firebase ID token in `Authorization: Bearer <token>`; a guest without the header; `401` for an invalid token |
| **Body** | `{ _functionName, ...data }`. Names: `get_`, `list_`, `listCard_`, `create_`, `update_`, `delete_`, `bulk_<collection>` |
| **Data** | get, delete `{ id }`; create `{ payload }`; update `{ id, payload }`; list `{ where, orderBy, limit, startAfterId, search }`; bulk `{ inserts, updates, deletes }` |
| **Idempotency** | `Idempotency-Key` header, else `idempotencyKey` in the body (create, update) |
| **Response** | `200` with the result; else `{ error, code, details }` with the matching status (`403` refused by an access rule, `404` unknown operation or row) |

Entities, schemas and access rules come from the server only; the request never carries them. A bulk is one Firestore transaction: any refused or invalid row rejects the whole request.

### When to use Vercel Functions vs Firebase/Supabase functions

- **Vercel Functions:** API routes, webhooks, third-party proxies - especially in Next.js apps
- **Firebase Cloud Functions:** Firestore triggers, heavy backend logic tied to Firebase
- **Supabase Edge Functions:** Database triggers, logic tied to Supabase

**Server secrets** for Vercel Functions go in Vercel Dashboard > Environment Variables (not `VITE_*` or `NEXT_PUBLIC_*` prefixed - those are exposed to the browser).

---

## Environment Variables

| File | What Goes Here | Loaded By |
|------|---------------|-----------|
| `.dndev.secrets` | `VERCEL_TOKEN` (gitignored) | `dndev deploy` |
| `apps/<app>/.env` | Public keys + `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` | Vite/Next.js + `dndev deploy` |
| `apps/<app>/.env.production` | Production overrides | Vite/Next.js (build --mode production) + `dndev deploy` |
| Vercel Dashboard | All production env vars (client + server) | Vercel runtime |

**Client vars** (browser-safe): `VITE_*` or `NEXT_PUBLIC_*` prefix.

`dndev deploy` creates the client vars the Vercel project does not have yet, with their production values (`.env`, then `.env.production` on top: what a production build reads); a variable Vercel already has is never overwritten. `dndev uat` does the same with `.env.uat` on the UAT project. To overwrite them all, run `dndev sync-secrets --platform vercel --app <app>`.

---

## Local Development

```bash
dndev dev
```

The app runs locally, talking to your backend (Firebase or Supabase) directly.

For local function emulation:

```bash
dndev emu
```

---

## Auth Redirect URLs (Supabase)

After deploying, configure Supabase so OAuth (Google, GitHub, etc.) redirects back to your Vercel URL instead of `localhost`.

**Supabase Dashboard > Authentication > URL Configuration:**

| Setting | Value |
|---------|-------|
| **Site URL** | Your production URL (e.g., `https://myapp.vercel.app`) |
| **Redirect URLs** | Add all deployment URLs where auth should work |

**Redirect URLs to add:**

- `http://localhost:5173` - local Vite dev
- `http://localhost:3000` - local Next.js dev
- `https://myapp.vercel.app` - production
- `https://*-yourteam.vercel.app` - Vercel preview deploys (wildcard)
- `https://mycustomdomain.com` - custom domain (if applicable)

> **Site URL is the fallback.** If the `redirectTo` sent by your app doesn't match any entry in Redirect URLs, Supabase falls back to Site URL. If Site URL is `localhost:3000`, your deployed app will redirect to localhost after OAuth. **Always set Site URL to production.**

---

## Custom Domain

1. Vercel Dashboard > Settings > Domains
2. Add your domain
3. Update DNS records as instructed by Vercel
4. If using Firebase Auth: update your `FIREBASE_AUTH_DOMAIN` env var to your custom domain
5. If using Supabase Auth: add your custom domain to **Supabase Dashboard > Authentication > Redirect URLs** and update **Site URL**

---

## Troubleshooting

**"Missing Vercel credentials"**
- Check `VERCEL_TOKEN` is in `.dndev.secrets` at project root
- Check `VERCEL_PROJECT_ID` is in `apps/<app>/.env`
- Run `dndev setup` to validate

**"403 Forbidden" / "token does not have access"**
- Hobby/free account? Remove `VERCEL_ORG_ID` from `apps/<app>/.env` - hobby accounts don't use team IDs
- Team account? Ensure the token is scoped to the correct team at https://vercel.com/account/tokens

**"401 Unauthorized" / "token is invalid or expired"**
- Generate a new token at https://vercel.com/account/tokens and update `.dndev.secrets`

**"404 project not found"**
- Check `VERCEL_PROJECT_ID` matches the Project ID in Vercel Dashboard > Project > Settings > General

**"Build fails on Vercel"**
- Check Root Directory is set to your app directory
- Ensure `package.json` has correct `build` script
- Check all `VITE_*` env vars are set in Vercel Dashboard

**"CORS error"**
- Vercel handles CORS for same-origin requests automatically
- For cross-origin browser calls: the CSP `connect-src` allows your backend (from its provider package); add other origins in `appConfig.headers.csp`. The framework's API routes set no CORS headers: call them from the same origin, or set the headers in your own route

**".env values not loading"**
- Vercel only reads env vars from its Dashboard, not from `.env` files
- Make sure all required vars are set in Vercel Dashboard > Environment Variables

---

**Token in `.dndev.secrets` + IDs in `.env` > `dndev deploy` > done.**
