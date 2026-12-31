# Animal Company 0.11 — Simple Vercel Setup

One shared backend for you and your friends. No Nakama server, no local testing, no Docker.

**How it works:** the game logs into your Vercel URL. Each friend gets their own account, wallet, inventory and avatar, all stored in one free Redis database.

---

## Step 1 — Get a free database (2 minutes)

1. Go to <https://console.upstash.com> and sign in → **Create Database** → name it `animal-company` → **Create**.
2. Open the database → **REST API** → copy these two values:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`

---

## Step 2 — Make 2 passwords

Generate two random strings (for example in PowerShell: `[guid]::NewGuid().ToString()` twice):

- `NAKAMA_SERVER_KEY` — the game's API key. **Remember this one**, you'll paste it into Unity in Step 5.
- `JWT_SECRET` — any long random string, just keep it private.

---

## Step 3 — Deploy the `backend` folder to Vercel

1. Put the `backend` folder in a GitHub repo (or copy just the `backend` folder into a new repo).
2. Go to <https://vercel.com> → **Add New… → Project** → import that repo. Set **Root Directory** to `backend` if the repo contains more than this folder.
3. Expand **Environment Variables** and add these 4 names and values:

   | Name | Value |
   | --- | --- |
   | `NAKAMA_SERVER_KEY` | your key from Step 2 |
   | `JWT_SECRET` | your random string from Step 2 |
   | `UPSTASH_REDIS_REST_URL` | from Step 1 |
   | `UPSTASH_REDIS_REST_TOKEN` | from Step 1 |

4. Click **Deploy**. Wait ~1 minute, then copy your URL, e.g. `https://animal-company-xxxx.vercel.app`.
5. Check it works: open `https://animal-company-xxxx.vercel.app/v2/health` in a browser → you should see `"status":"ok"`.

That's the whole server. The shop catalog (items + products) is created automatically on the first request.

---

## Step 4 — Point the game at your URL

Open `Assets\Scripts\AnimalCompany\AnimalCompany\API\AnimalCompanyAPI.cs` and edit **only** these two constants:

```csharp
#if UNITY_EDITOR
    public const string API_ORIGIN_LOCAL = "https://animal-company-xxxx.vercel.app";
#else
    public const string API_ORIGIN_LOCAL = "https://animal-company-xxxx.vercel.app";
#endif

    public const string API_TOKEN_LOCAL = "your-NAKAMA_SERVER_KEY";
```

Replace both `API_ORIGIN_LOCAL` lines with your Vercel URL (no trailing slash) and `API_TOKEN_LOCAL` with your `NAKAMA_SERVER_KEY`.

---

## Step 5 — Build and share with friends

Build the game (Meta Quest APK) and send that **same build** to your friends. Each friend logs in with their own Oculus account and gets their own player data on your shared backend. No per-friend setup.

**Recommended before sharing:** create your own free Photon Fusion + Voice apps at <https://dashboard.photonengine.com>, then add `PHOTON_APP_ID` and `PHOTON_VOICE_APP_ID` to Vercel env vars and redeploy. Otherwise the game uses the default public Photon IDs, which other players may also be on.

---

## Optional tweaks (add as Vercel env vars and redeploy)

| Name | What it does | Default |
| --- | --- | --- |
| `STARTING_SOFT_CURRENCY` | Coins a new player starts with | `1000` |
| `STARTING_HARD_CURRENCY` | Gems a new player starts with | `1000` |
| `DAILY_REWARD_SOFT_CURRENCY` | Coins from the daily reward | `100` |
| `BANNED_USER_IDS` | Comma-separated IDs to ban | empty |

To change shop prices or products, edit `api\_lib\catalog.js` and redeploy.

---

## Giving players gems or coins

Open the click-and-slider admin page (no game rebuild needed):
```
https://your-url.vercel.app/admin.html
```
Enter your admin key, press **Load**, click a player, move the Coins/Gems sliders, and press **Grant**. If a player shows as `Meta <ID>` (Meta returned an empty display name), type a nickname in the **Name for selected player** box and press **Save name**.

Or use direct links:

1. See player display names:
   ```
   https://your-url.vercel.app/v2/admin/players?key=wirefire11
   ```
   (Add `&full=1` if you also want IDs and balances.)
2. Give gems (hard currency) or coins (soft currency):
   ```
   https://your-url.vercel.app/v2/admin/grant?key=wirefire11&user=PLAYER_NAME&gems=500&coins=200
   ```

- `user` can be a name from step 1, or a player ID / Meta user ID. Editor/device-only accounts are hidden from the list. If Meta returns an empty display name (common in App Lab dev mode), the Quest account shows as `Meta <MetaUserID>` until a display name is available.
- `gems` and `coins` are **added** to their current balance. Add `&set=true` to set an exact balance instead.
- The key is `ADMIN_KEY` if you set that Vercel env var, otherwise `NAKAMA_SERVER_KEY`.

To give everyone a bigger starting balance, set `STARTING_SOFT_CURRENCY` / `STARTING_HARD_CURRENCY` in Vercel and redeploy (affects new accounts only).

---

## If something goes wrong

- **Login fails / "invalid server key"** — `API_TOKEN_LOCAL` in Unity and `NAKAMA_SERVER_KEY` in Vercel don't match.
- **`/v2/health` doesn't load** — check the Vercel deployment URL and the Upstash credentials.
- **Empty shop** — check Upstash credentials in Vercel env vars; the catalog seeds on the first request.

*(For reference, `npm run test` runs a local smoke test, but you don't need it to deploy.)*
