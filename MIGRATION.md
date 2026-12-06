# Render free → Railway Hobby

This is a manual runbook, not an executed migration. Merge the stats/readiness branch with the separately shipped UI work and review that combined version before moving hosting. No browser code or package engines need changing.

## Set up Railway

1. In Railway, select the Hobby plan, create a new project from GitHub, and select `trewrightserves/2-and-a-possible`. Select the reviewed branch/commit containing both workstreams; do not accidentally deploy an older `main`. Creating the service may trigger an initial deployment.
2. Use the repository root. `railway.json` pins `npm start` and the `/` healthcheck. Leave the Node engine in `package.json` as-is and let Railway supply `PORT` (the server already reads it).
3. Keep **one replica** in one region: rooms, WebSocket sessions, and live counters are process-local. Turn **Serverless off** under Settings → Deploy so the service stays on.
4. Attach a persistent volume at `/app/data`. The activity file defaults to `/app/data/stats.json` with Railway's `/app` application directory. Set `ACTIVITY_STATS_FILE=/app/data/stats.json` explicitly to make the path unambiguous. Without a volume, container replacement loses history even on Hobby. Optionally set the existing career-record variable `STATS_FILE=/app/data/player-records.json` to persist career records separately; never point both stores at the same file. Existing Render career records need a separate copy if preservation is required; nothing transfers them automatically.
5. Set `STATS_KEY` to a long, random secret in Railway service variables. Keep it private; do not paste the stats URL into public descriptions. `/stats?key=<URL-encoded-secret>` is the owner page; unset or incorrect keys return 404. The query key can appear in browser history or access logs, so treat that URL as a secret.
6. Under Settings → Networking → Public Networking, generate a Railway domain. Wait for the deployment and `/` healthcheck to pass. Record the new HTTPS URL below before changing public links.

New public URL: https://2-and-a-possible-production.up.railway.app
Verified commit: 71bf779 (merge of railway-and-stats into main)
Verification date: 2026-12-06

## Verify before changing links

1. Open the generated HTTPS domain in two independent browser sessions/devices. Confirm the page and character images load and WebSocket connections work.
2. Create a lobby in one session; join its code from the other. Confirm both names and seats appear correctly. Add a bot manually, then start with an empty seat to verify automatic bot filling too.
3. Play one complete hand through bidding, card play, and scoring. Continue the game through a winner to validate game completion, then try Play Again. Confirm normal reconnect behavior after refreshing a player's page.
4. Open the private stats page. Confirm connected humans/open rooms, rooms created, human joins, manual and automatic bot seats, games started and games completed. Counts are events, not unique players: creators and successful reconnects count as joins; concurrent humans are open WebSocket clients, including clients still in the lobby screen. Days use UTC.
5. Wait at least 10 seconds. Check the volume has `stats.json`, then restart only after the test game is finished and verify today's totals survive. Live connections, rooms and since-boot counters reset; daily history retains 90 days and the page shows 14. Hard crashes may lose up to roughly 10 seconds of activity; clean SIGTERM/SIGINT flushes pending history. Check logs for storage errors.
6. Verify `/stats` without a key and with a wrong key returns 404. Confirm the new domain still works after an idle period, with Serverless disabled.

## Flip the public link inventory

Only after verification, replace `https://two-and-a-possible.onrender.com` with the verified Railway HTTPS URL in each location. These are owner-supplied locations, not an audited list of accessible posts; record the specific video/post URLs while updating.

- [ ] Facebook testers group description.
- [ ] YouTube how-to video description (including any repeated game links).
- [ ] Pinned comments on YouTube and Facebook/tester posts that link to the game.

Click each edited link from a logged-out/private session. Search those descriptions and pinned comments for `two-and-a-possible.onrender.com` to catch leftovers. Never replace a game link with the private stats URL.

## One-week Render fallback

Keep the Render service intact for **one week after verified cutover**, and record that date. Do not delete it during launch verification. Old Render rooms and new Railway rooms are separate; ask testers to finish or recreate tables on the new URL. If Railway fails during the week, restore the inventoried public links to `https://two-and-a-possible.onrender.com`, allow Render free to wake up, and verify create/join/play there. Railway activity history and rooms do not transfer back automatically.

After a stable week, check remaining old links, preserve any required records, and have the owner delete the Render service. Railway still loses active games on process restart/deploy; always-on hosting and a stats volume do not persist game state. Schedule later deployments around active tables.

References: [config as code](https://docs.railway.com/config-as-code), [healthchecks](https://docs.railway.com/deployments/healthchecks), [persistent volumes](https://docs.railway.com/volumes), [Serverless settings](https://docs.railway.com/pricing/cost-control). The `/` healthcheck gates deployment readiness; Railway does not use it for continuous monitoring.
