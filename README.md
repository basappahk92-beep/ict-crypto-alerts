# ICT Crypto Desk — background phone alerts

Runs every ~5 minutes on GitHub Actions (free), checks the top coins with the **same rules as the live app**
(https://ict-crypto.vercel.app), and sends a push notification to your phone through [ntfy](https://ntfy.sh).

You get a notification when:
- a trade becomes **ready** (entry, stop, target, how long the entry order stays valid), and
- price **reaches the entry** of a trade you were already told about.

Each setup is announced once. Expired or finished setups are never sent.

## Setup (already done for you)
1. Install the free **ntfy** app on your phone and subscribe to your private topic name.
2. The topic name is stored as the GitHub secret `NTFY_TOPIC` (never in the code).
3. Workflow: `.github/workflows/alerts.yml`. Script: `scripts/alerts.mjs`.

## Settings (edit the workflow's `env:` block)
| Variable | Default | Meaning |
|---|---|---|
| `COINS_N` | 40 | how many top coins to watch |
| `TIMEFRAMES` | `1h,4h` | which timeframes to watch |

## Good to know
- GitHub can delay scheduled runs by a few minutes, so alerts are not instant.
- GitHub pauses scheduled workflows after 60 days with no repository activity — re-enable under the **Actions** tab if that happens.
- Anyone who knows your topic name can read your alerts, so keep it private.
- Educational tool, not financial advice.
