# services/api

## Deploy note: TRUST_PROXY

`TRUST_PROXY` picks where the `/api/symbols` rate limit gets the visitor's IP (`src/client-ip.ts`).
A forwarding header is only as trustworthy as the one proxy allowed to reach the API, so:

- `off` (default): the socket address. Use it whenever clients can reach the API port directly.
- `cloudflare`: `CF-Connecting-IP`. Set it only when the API is reachable solely through Cloudflare Tunnel.
- `nginx`: `X-Real-IP` set by our nginx, else the last `X-Forwarded-For` entry. Set it only when only
  nginx can reach the API port.

Any other value stops the API at startup.
