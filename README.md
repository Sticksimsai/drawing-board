# The Drawing Board

An infinite shared sheet of paper. Pan anywhere, zoom, and stick a note — text, a drawing, an image — wherever you like. Live for everyone, completely free.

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
| `OWNER_SECRET` | recommended | Owner mode: open the site once as `/?owner=SECRET`. Owner posts as "Whiteboard", can attach video, delete notes, clear the board |
| `ANTHROPIC_API_KEY` | for uploads | Enables the AI image check. Without it, image uploads are disabled (fail closed); text and drawings still work |
| `MODERATION_MODEL` | no | Default `claude-haiku-4-5` |
| `X_URL` | no | The X link in the nav |

## Owner actions

- Open `/?owner=YOUR_SECRET` once in a browser — owner mode is remembered on that device.
- Clear the whole board: `curl -X POST https://YOUR-URL/api/admin/clear -H "x-owner-key: YOUR_SECRET"`
- Delete one note: ✗ button on each note while in owner mode.
