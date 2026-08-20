# OpenCode Free Proxy — Cloudflare Worker

Cloudflare Worker implementation of the supplied OpenAI/Anthropic proxy.

## Endpoints

- `GET /health`
- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/messages`

## 1. Install

```bash
npm install
```

Install Wrangler/login if needed:

```bash
npx wrangler login
```

## 2. Set the API key secret

Recommended:

```bash
npx wrangler secret put PROXY_API_KEY
```

You can also create additional keys:

```bash
npx wrangler secret put PROXY_API_KEY_1
npx wrangler secret put PROXY_API_KEY_2
npx wrangler secret put PROXY_API_KEY_3
```

The Worker also accepts `PROXY_API_KEY_4` through `PROXY_API_KEY_10`.

Do NOT put real API keys in `wrangler.toml`.

## 3. Local development

Create a `.dev.vars` file (do not commit it):

```dotenv
PROXY_API_KEY=replace-with-a-long-random-secret
```

Then:

```bash
npm run dev
```

## 4. Deploy

```bash
npm run deploy
```

Wrangler will print the Worker URL.

## 5. Test

Health:

```bash
curl https://YOUR-WORKER.workers.dev/health
```

Models:

```bash
curl https://YOUR-WORKER.workers.dev/v1/models
```

OpenAI-compatible request:

```bash
curl https://YOUR-WORKER.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer YOUR_PROXY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "big-pickle",
    "messages": [
      {"role": "user", "content": "Say hello in one sentence."}
    ],
    "stream": false
  }'
```

Anthropic-compatible request:

```bash
curl https://YOUR-WORKER.workers.dev/v1/messages \
  -H "x-api-key: YOUR_PROXY_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "big-pickle",
    "max_tokens": 256,
    "messages": [
      {"role": "user", "content": "Say hello in one sentence."}
    ],
    "stream": false
  }'
```

## Important

This Worker uses `fetch()` for the upstream request rather than Node's `https.request()` and does not use `fs`, `app.listen()`, or a local `api-keys.json`.

The upstream endpoint and model names are preserved from the supplied code. Availability, rate limits, and upstream behavior are controlled by the upstream service and can change independently of this Worker.

The Worker returns CORS headers because this proxy may be called by browser-based clients. If you do not need browser access, restrict `Access-Control-Allow-Origin` before exposing it publicly.

The session identifier is stateless and deterministic per authenticated proxy key. This avoids relying on in-memory Worker globals, which are not suitable as persistent storage.

## Security

Treat the proxy API key as a credential. Do not commit `.dev.vars`, secrets, or generated credentials to Git.

If you expose this Worker publicly, consider adding Cloudflare WAF/rate limiting or another per-key rate limiter. Authentication alone does not prevent one valid key from consuming the upstream free-model quota rapidly.
