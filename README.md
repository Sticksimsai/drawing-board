# The Drawing Board

An infinite shared sheet of paper. Pan anywhere, zoom, and stick a note — text, a drawing, an image — wherever you like. Live for everyone, with SOL-paid extras.

## Run

```
npm install
DATABASE_URL=postgres://... node server.js
```

The schema in `schema.sql` is applied automatically on boot.

## Environment variables

| Var | Required | What it does |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string |
| `OWNER_SECRET` | recommended | Owner mode: open the site once as `/?owner=SECRET`. Owner posts as "Whiteboard", all paid features free, video allowed, can delete notes |
| `ANTHROPIC_API_KEY` | for uploads | Enables the AI image check. Without it, image uploads are disabled (fail closed); text and drawings still work |
| `MODERATION_MODEL` | no | Default `claude-haiku-4-5` |
| `WALLET_ENCRYPTION_KEY` | for payments | Any long random string. Enables SOL payments (deposit-wallet secrets are encrypted with it). Without it, paid features are off |
| `SOLANA_RPC_URL` | no | Default `https://api.mainnet-beta.solana.com` |
| `TREASURY_WALLET` | for sweeps | Your Solana address. Hourly sweep moves collected SOL here (balance minus fee) |
| `PRICE_MEGA_SOL` / `PRICE_COLOR_SOL` / `PRICE_PRIME_SOL` | no | Defaults 0.1 / 0.01 / 1 |
| `X_URL` | no | The X link in the nav |

## Owner actions

- Open `/?owner=YOUR_SECRET` once in a browser — owner mode is remembered on that device.
- Clear the whole board: `curl -X POST https://YOUR-URL/api/admin/clear -H "x-owner-key: YOUR_SECRET"`
- Delete one note: ✗ button on each note while in owner mode.

## Payments

Each purchase gets a fresh deposit address (secret stored encrypted, server-side only). A checker polls every 15 s (batched RPC); `received >= amount` approves, late payments up to 24 h after the 30-minute window still credit. An hourly sweep sends balance−fee to `TREASURY_WALLET`.
