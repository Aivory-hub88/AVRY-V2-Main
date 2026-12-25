# aivory-native-bridge

The zero-signup toolkit backend for Cerveau's agent types. One HTTP MCP route
per agent type (`/mcp/<agent>`), each tool forwarding to that agent's single
n8n webhook, which branches internally on the `action` field.

**This directory was untracked until 2026-08-30.** It ran only from
`/home/ubuntu/aivory-native-bridge` on `tencent-vps`, so every tool added to
it existed in exactly one place with no history. This copy is the record; the
VPS is still where it executes.

## Deployment

There is no build step. Deploying is copying the changed `.mjs` files to
`/home/ubuntu/aivory-native-bridge/` and restarting:

```
sudo systemctl restart aivory-native-bridge
```

It listens on `127.0.0.1:4100` and is referenced from Cerveau's `config.toml`
as `http://127.0.0.1:4100/mcp/<agent>` with `tenant_entity_query_param`.

## Shape

- `server.mjs` — MCP session handling, `x-bridge-key` auth, tenant-id
  validation, the n8n webhook call, and the optional per-tool `postProcess`
  hook (used by `pipeline_summary` for currency conversion).
- `agents/<agent>.mjs` — one module per agent type: `agentType`, `mcpPath`,
  `webhookEnvVar`, and a `tools` array of `{name, description, inputSchema,
  action}` (plus optional `postProcess`).

`tenant_id` is bound at session-init time from the connection URL and injected
by the server; no tool's `inputSchema` declares it, so a calling model has
nothing to override.

## Prospect search (internal accounts only)

`find_local_businesses`, `company_profile`, `find_company_people` and
`verify_work_email` on the leads agent use the tapinall data catalog, paid per
call. `prospect.mjs` enforces the limits:

- only tenants in `PROSPECT_TENANT_IDS`; for everyone else the tools are not listed;
- a shared daily budget, `PROSPECT_DAILY_CAP_USD` (default 1), kept in
  `aivory_ops.prospect_spend`. It is reserved before a call and corrected to the
  real cost after it. If Postgres can't be reached, no call is made;
- at most 10 people per search; private mail addresses and phone numbers are dropped.

Do not add customer tenants before tapinall has confirmed in writing that its data
may be used in a product for customers.

To turn it on: run `migrations/2026-12-26-prospect-spend.sql`, set the three
variables in `.env`, run `ops/deploy/apply_prospect_config.py` on Cerveau's
`config.toml`, then restart both services. To turn it off, empty
`PROSPECT_TENANT_IDS` and restart the bridge.

## Sandbox tools

`sandbox.mjs` serves `/mcp/sandbox`, shared by all agents: render a PDF or a
spreadsheet, extract text from a PDF, run a command. It forwards to the
avry-sandbox service (own repo) at `AVRY_SANDBOX_URL`. Like every route, it needs
a `tenant_id`; the sandbox itself does not receive it.

## Secrets

Copy `.env.example` to `.env` on the VPS and fill it. The real `.env` is mode
0600 and is never committed. Note `N8N_SHARED_SECRET` is duplicated as a
literal inside each n8n workflow's "Check Bridge Secret" node — rotating it
means changing both.
