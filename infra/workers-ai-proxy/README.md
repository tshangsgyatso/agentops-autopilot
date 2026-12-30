# Workers AI proxy

This proxy is deployed separately from the AgentOps Autopilot app, in the owner's Cloudflare account, at:

`https://agentops-autopilot-ai.tshangsgyatso.workers.dev`

The app calls that Worker. Deploying this Next.js app does not deploy the proxy.

The deployed Worker source is in `worker.js`. `wrangler.toml` names the Worker `agentops-autopilot-ai`, sets `main` to `worker.js`, uses compatibility date `2025-09-01`, and binds Workers AI as `AI`. The secrets `TURNSTILE_SECRET` and `TICKET_SECRET` are set with `wrangler secret put`. They are not stored in this repository.

## Human check

`POST /v1/ticket`

Headers:

- `content-type: application/json`
- `x-agentops-client: agentops-autopilot`

Body: `{ "turnstileToken": "<token from the browser widget>", "remoteip": "<client ip, optional>" }`

The Worker calls Cloudflare Turnstile siteverify. A ticket is issued only when siteverify succeeds and the hostname is `agentops-autopilot.apps.grok.bot`. Success is HTTP 200 `{ ok: true, ticket, expiresAt }`. The ticket expires after 300 seconds. Turnstile tokens are single-use. A missing or failed token returns HTTP 401.

## Chat

`POST /v1/chat`

Headers:

- `content-type: application/json`
- `x-agentops-client: agentops-autopilot`
- `x-agentops-ticket: <ticket>`

Without a valid unexpired ticket, the Worker returns HTTP 401 and does not call the model.

Body:

- `model`: one of `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/mistralai/mistral-small-3.1-24b-instruct`, `@cf/openai/gpt-oss-20b`, `@cf/meta/llama-4-scout-17b-16e-instruct`, `@cf/google/gemma-4-26b-a4b-it`. If the model is omitted or not on that list, the Worker uses `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. The app sends `@cf/meta/llama-3.3-70b-instruct-fp8-fast`.
- `messages`: OpenAI-style messages, at most 12
- `max_tokens`: up to 3000, default 1500
- `temperature`: optional

## Response

HTTP 200:

```json
{
  "model": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "latencyMs": 0,
  "result": {}
}
```

`result` is an OpenAI-style chat completion. Final text is in `result.choices[0].message.content`.

Errors:

- 401: missing or invalid Turnstile token, or missing or invalid ticket
- 403: bad client tag
- 413: request too large
- 400: bad input
- 429: quota or rate limit
- 502: other model errors

The proxy uses a Workers AI binding. The app does not send a Cloudflare API token, and it does not hold the Turnstile secret.
