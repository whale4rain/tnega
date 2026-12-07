# @tnega/server-links

Tnega servers linked to this computer's host, so their sessions list next to
this computer's own (Settings → Servers). Mounted through `serverLinksCapability`
(`packages/runtime`) only on a host nobody signs in to.

- `GET /api/servers`, `POST /api/servers {url,label}`, `DELETE /api/servers?id=`
- `POST /api/servers/sign-in {id,login,password}`, `POST /api/servers/sign-out {id}`
- `/api/remote/<id>/api/…` → the server's `/api/…` with the device token.

Links and tokens: `<tnega home>/servers.json` (0600). Loopback requests only.
Design: `docs/plans/cloud-and-local-sessions.md`.
