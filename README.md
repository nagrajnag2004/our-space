# Our Space — Private Backend & Hosting Setup

A private, two-person space for sharing reels, 24-hour daily thoughts, and one photo a day — powered by **Supabase** (Auth, Postgres, Private Storage, Realtime) and hosted on **Vercel** or **Netlify**.

## Privacy & Security Model
- **Two-email allowlist:** Only the two verified emails in `public.allowed_members` (`her` and `me`) can read or write any data.
- **Database Row Level Security (RLS):** Postgres enforces that you can only insert or delete items in your own column, and only one photo per rolling 24-hour period.
- **Private Storage:** Photos live in a private `moments` bucket and are served via short-lived signed URLs after login.
- **24-hour expiration:** RLS immediately hides posts/photos once `expires_at <= now()`, and `/api/cleanup` permanently deletes expired rows and storage objects on a daily Vercel Cron schedule.
- **Search engine hidden:** Both `index.html` and hosting headers set `noindex, nofollow`.

---

## 1. Set Up Supabase (Free Tier)
1. Create a free project at [supabase.com](https://supabase.com).
2. Open **SQL Editor → New query**, paste the contents of `supabase/schema.sql`, **replace `her@example.com` and `me@example.com` with your two real email addresses**, and click **Run**.
3. Go to **Authentication → Providers** and enable:
   - **Email** (Magic Link / OTP is enabled by default), and/or
   - **Google** (add your Google OAuth Client ID & Secret).
4. Go to **Authentication → URL Configuration**:
   - Set **Site URL** to your deployed URL (e.g. `https://our-space-xyz.vercel.app`).
   - Under **Redirect URLs**, add `https://our-space-xyz.vercel.app` (and `http://localhost:3000` if testing locally).
5. Copy your credentials from **Project Settings → API**:
   - **Project URL** (`SUPABASE_URL`)
   - **anon / public key** (`SUPABASE_ANON_KEY`)
   - **service_role key** (`SUPABASE_SERVICE_ROLE_KEY`) — *keep this secret, server-side only!*

---

## 2. Host on Vercel (Recommended — includes automatic 24h cleanup cron)
1. Push this folder to a **private** GitHub repository (or deploy directly with the Vercel CLI).
2. Import the repo into [vercel.com](https://vercel.com) (Framework Preset: **Other**).
3. In Vercel **Project Settings → Environment Variables**, add:
   - `SUPABASE_URL` = your Supabase Project URL
   - `SUPABASE_ANON_KEY` = your Supabase anon key
   - `SUPABASE_SERVICE_ROLE_KEY` = your Supabase service_role key
   - `CRON_SECRET` = any random secret string (Vercel sends this automatically to `/api/cleanup` during cron runs)
4. Deploy! Vercel serves the static site, `/api/env` supplies the public Supabase config, and `vercel.json` runs `/api/cleanup` daily at 03:00 UTC to purge expired photos and thoughts.

> **Alternative — Netlify:** Put `supabaseUrl` and `supabaseAnonKey` into `config.js` and drag-and-drop the folder into Netlify Drop (or connect via Git). Expired posts/photos still disappear immediately at 24h via Postgres RLS; you can delete old storage objects via a Supabase Scheduled Edge Function if desired.

---

## 3. Local Preview
1. Copy your `supabaseUrl` and `supabaseAnonKey` into `config.js` (remember not to commit keys if using a public repo — though `anon` keys are safe with RLS enabled).
2. Serve the folder locally (required for OAuth/magic-link redirects), e.g.:
   ```bash
   npx serve .
   ```
3. Open `http://localhost:3000` and make sure `http://localhost:3000` is in Supabase **Authentication → URL Configuration → Redirect URLs**.
