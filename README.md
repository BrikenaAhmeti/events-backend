# Feliam backend

Production-oriented NestJS API for the multi-tenant Feliam event concierge product. The backend is authoritative for authentication mediation, authorization, tenant isolation, event state, guest access, documents, knowledge retrieval, invitations, jobs and audit history.

## Stack


- Node.js 22 LTS and pnpm
- NestJS modular monolith with `@nestjs/cqrs`
- Prisma and Supabase-hosted PostgreSQL
- `pgvector` for event-scoped semantic retrieval
- Supabase Auth for platform identity
- private Supabase Storage with signed download URLs
- OpenAI Responses API and embeddings behind an `AiProvider`
- Resend or SMTP behind an `EmailProvider`
- Socket.IO through a NestJS gateway
- PostgreSQL-backed jobs and transactional outbox
- Vitest, ESLint, Prettier and strict TypeScript

No Docker, Redis, local PostgreSQL, MinIO, Supabase Realtime, external vector database, GraphQL or microservices are required.

## Quick start

```bash
cd /Users/brikenaahmeti/events-ai-backend
corepack enable
pnpm install
cp .env.example .env
pnpm prisma:generate
pnpm db:migrate:deploy
pnpm db:seed
pnpm dev
```

The API listens on `http://localhost:3000/api/v1`. Swagger is available at `http://localhost:3000/api/docs`.

## Vercel deployment

The checked-in Vercel configuration uses the NestJS framework preset and the Hobby plan's five-minute Fluid compute limit for streamed and post-response work. The build command regenerates Prisma Client before compiling NestJS, including when Vercel restores cached dependencies.

1. Create a Vercel project with this backend directory as its root.
2. Add every required production variable from `.env.example`.
3. Set `NODE_ENV=production`, `FRONTEND_URL` to the exact deployed frontend origin and `PUBLIC_APP_URL` to the same frontend URL.
4. Keep `COOKIE_DOMAIN` empty. If frontend and backend use separate `.vercel.app` project domains, set `COOKIE_SAME_SITE=none`. With `app.yourdomain.com` and `api.yourdomain.com`, `lax` is preferred.
5. Apply the production migration once from a trusted machine with `pnpm db:migrate:deploy`.
6. Deploy with `pnpm dlx vercel`, then promote with `pnpm dlx vercel --prod`.

For SMTP on Vercel, use port `465` or `587`, not port `25`. The durable PostgreSQL queues are drained with Vercel's post-response runtime while normal long-running deployments retain their timer-based workers. Concierge answers stream directly over authenticated HTTP and do not rely on a WebSocket connection. Socket.IO remains a best-effort enhancement for document, invitation and event progress updates.

### Scheduled queue retries

Serverless deployments also need a scheduled trigger: retries become eligible after a delay, and a large invitation batch can outlast one request. Set `CRON_SECRET` to a random secret of at least 32 characters and configure a trusted scheduler to call `GET /api/v1/internal/jobs/run` with `Authorization: Bearer <CRON_SECRET>` every minute. The endpoint fails closed without the secret and uses the same durable worker leases and retry limits as normal requests. Never put this secret in frontend variables or a URL.

On Vercel Pro, add `{"path":"/api/v1/internal/jobs/run","schedule":"* * * * *"}` to the `crons` array in `vercel.json`; Vercel supplies the configured secret in the Authorization header. Vercel Hobby allows only daily cron schedules, so use an external scheduler for timely retries on that plan. A daily run is insufficient for events with a short access window. See [Vercel cron authentication](https://vercel.com/docs/cron-jobs/manage-cron-jobs) and [plan limits](https://vercel.com/docs/cron-jobs/usage-and-pricing). No production scheduler has been provisioned by this change.

Continuously running deployments already poll the queue and do not need this endpoint. Monitor failed invitations and retry after correcting provider errors. SMTP acknowledgement does not guarantee delivery to the recipient's inbox.

## Supabase setup

1. Create a development Supabase project.
2. Open Project Settings → Database and copy the pooled runtime connection into `DATABASE_URL`.
3. Copy the direct/session connection into `DIRECT_DATABASE_URL`. Prisma migrations must use a connection that supports DDL and is not transaction-pooled.
4. Copy the project URL, publishable key and backend-only secret key into the matching variables.
5. In Storage, create a private bucket and set its name in `SUPABASE_STORAGE_BUCKET`.
6. Configure the frontend application URL as an allowed Auth redirect URL.
7. Run `pnpm db:migrate:deploy`. The migration enables `citext` and `vector` and creates the HNSW vector index.

### Event and dashboard read performance

Set `connection_limit=3` in the pooled `DATABASE_URL` for local development and in the deployed backend's environment. A limit of `1` serializes the events page's list and filter requests as well as the dashboard's parallel queries. Keep the other connection options intact and size the limit against the database pooler's capacity and the number of backend instances. The backend runs in `fra1`, alongside the Frankfurt database.

The Prisma client enables [`relationJoins`](https://www.prisma.io/docs/orm/v6/prisma-client/queries/relation-queries#relation-load-strategies-preview). Account permissions, initial event pages, event details and dashboard cards use joins, reducing network round trips without caching authorization. The current Prisma runtime falls back to three bounded relation queries for cursor event pages; the read-only integration test verifies identical records, tenant scope and pagination for both strategies. `pnpm build` regenerates the client before compilation, so a restored Vercel dependency cache cannot leave an older client type definition in place. This client setting needs no database migration.

Run `pnpm build` and `node scripts/profile-reads.cjs` to measure read latency using the configured database. The probe only reads data and prints timings and query counts. For comparison, use `PROFILE_POOL_SIZE=1 PROFILE_RELATIONS=query node scripts/profile-reads.cjs`, then `PROFILE_POOL_SIZE=3 PROFILE_RELATIONS=join node scripts/profile-reads.cjs`. These overrides only affect the probe. Timings include network latency from the machine running it, not browser rendering or token verification.

Prisma application authorization is the primary database access boundary. This implementation does not represent Supabase RLS as protecting a Prisma connection that may use a bypass-capable role. If RLS is added later, use and test a non-bypass database role while retaining all NestJS policies.

Supabase Storage uses the same `SUPABASE_URL` and backend-only `SUPABASE_SECRET_KEY` as administrative authentication. The bucket must remain private. Object keys are server generated and tenant/event scoped, original filenames are metadata only, and browsers receive only short-lived signed download URLs.

On Vercel, event setup files, event documents, and guest-list imports support files up to 20 MB. Files above 4 MB use a signed, direct browser upload to the private Supabase Storage bucket, followed by authenticated backend validation and processing. Smaller files continue through the API. Keep the private bucket's file size limit at 20 MB or higher.
Guest-list previews and confirmations must also fit within the 4 MB JSON request/response budget; very detailed lists should be split into smaller batches.

## Email setup

SMTP is the default provider. Fill `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` and `EMAIL_FROM`. Port `587` normally uses `SMTP_SECURE=false` with STARTTLS; port `465` normally uses `SMTP_SECURE=true`. Vercel blocks outbound SMTP port `25`, so use `465` or `587`. Staff and guest mail is processed by the PostgreSQL worker with stable message identifiers and bounded retries. Password recovery uses a Supabase-generated recovery token delivered through the same selected `EmailProvider`, so the application SMTP configuration covers account recovery too.

Resend remains an optional alternative. Set `EMAIL_PROVIDER=resend`, verify a sending domain and fill `RESEND_API_KEY` and `EMAIL_FROM` only if you choose it later.

All application emails (staff invitations, guest invitations and password resets) use the same responsive Feliam layout: the bundled inline logo, descriptive subject and preview text, primary action button, fallback URL, help contact and an explanation of why the recipient received the message. Both SMTP and Resend send HTML plus a complete plain-text alternative. Guest invitations additionally include the host, dates with timezone, venue and destination, and a personal inline QR code. One independently generated personalized URL is sent per unsent guest. The URL and QR carry only an opaque random token and no guest PII.

Use these sender and footer settings in local `.env` and in the deployed backend environment:

```dotenv
EMAIL_FROM="Feliam <info@feliam.com>"
EMAIL_REPLY_TO=info@feliam.com
EMAIL_WEBSITE_URL=https://feliam.com
```

`EMAIL_REPLY_TO` must be a monitored mailbox; it is also the help address in the footer. `EMAIL_WEBSITE_URL` is the public Feliam website. `PUBLIC_APP_URL` controls invitation, activation and recovery links and must point to the live HTTPS frontend in production. The logo is copied from the frontend's existing Feliam asset and bundled by Nest into the backend build, so it does not depend on the recipient being able to load frontend assets.

Changing the template or `EMAIL_FROM` alone cannot fix spam placement. A personal Gmail login such as `feliamltd@gmail.com` can [rewrite the From header](https://nodemailer.com/guides/using-gmail#gmail-rewrites-the-from-header). To send as `info@feliam.com`, use SMTP credentials/relay authorized for that domain, a properly configured Google Workspace send-as identity, or Resend with the domain verified. Do not replace only `SMTP_USER` while keeping another account's password. Publish the chosen provider's SPF and DKIM records and configure DMARC with alignment to the From domain; confirm these pass using Gmail's “Show original” on a delivered message. See [Google's sender guidelines](https://support.google.com/mail/answer/81126?hl=en). DNS records and mailbox/provider verification are external setup, not changes that email HTML can make. Inbox placement also depends on sender reputation and recipient feedback.

SMTP now requires encrypted transport and uses a stable Message-ID under the configured sender domain. Resend retains its existing idempotency key. No marketing tracking or unrelated promotional content is added to account emails.

Generate local previews and `.eml` files without sending anything with `pnpm exec tsx scripts/preview-emails.ts`. It writes HTML, plain text and MIME email files to the system temporary directory; an optional output directory can be passed as the final argument. These use demonstration links only. Open `index.html` to review all three templates. For a real delivery check, verify the deployed environment and send only to an authorized test recipient, then inspect the received authentication headers.

## WhatsApp guest messaging

Use the **WhatsApp number** field or import column for guests who have agreed to receive invitations and updates. Include the international country code. To send an existing invitation after adding a number, choose **Send existing invitations on WhatsApp** on the Guest access page.

Guests can tap **Start chat** or ask a question directly. Feliam checks the WhatsApp number against active personal invitations sent to that number. Guests do not enter their name or email in WhatsApp. If two guests have invitations to the same event on one number, each can tap **Start chat** on their own invitation.

When a question could refer to several events, Feliam lists each event separately with the local date, time and venue when available. Guests can choose by name, send one or more numbers such as `1, 3` or send `ALL`. The original question is answered separately for each selection. The chat closes four hours after the event ends. Replies after the cutoff receive an automatic closing message. Cancelled events have a separate notice.

On the web, each personal invitation opens its own session. Guests can switch between active events already verified in the same browser under the same registration email or ask about several at once.

Send `EVENTS` to switch events, `HELP` for the organizer’s contact details or `STOP` to unsubscribe. Guests can change language by writing the next question in that language.

### Test and live setup

1. Apply the database migrations. Configure the five `WHATSAPP_TEST_` values in `.env.example` for the Feliam test sender. Set `WHATSAPP_MODE=test` and restrict `WHATSAPP_TEST_RECIPIENTS` to comma-separated international numbers approved in Meta. The default mode is `off`.
2. In the [Meta App Dashboard](https://developers.facebook.com/apps), use the sender’s app secret and a matching webhook verification token of at least 32 characters. Verify `https://<backend-host>/api/v1/webhooks/whatsapp` and subscribe the intended messaging account to `messages`.
3. Prepare both templates below on each Feliam account and check [template approval](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview) before sending. Use `en_US`, positional variables and the footer **Reply STOP to unsubscribe.** Both templates are text only. The invitation has one quick reply. The backend sends its payload as `feliam_start_chat`. The legacy v1 names map to v2.
4. Test with an opted-in test guest. Check **Start chat**, a direct question, switching languages and events, and an event update. When Meta explicitly rejects an unavailable template with code `132001`, the worker defers the job in 15-minute intervals for up to a day before normal failure handling. It never falls back to the old web link.
5. For a later live launch, confirm billing, Meta approvals and the production sender. Set the five `WHATSAPP_LIVE_` values, including a credential with `whatsapp_business_messaging`. Select `WHATSAPP_MODE=live` only when ready to send. Environment changes take effect on a new deployment.

For an offline delivery check, point `WHATSAPP_TEST_DATABASE_URL` at a migrated local scratch database and run `pnpm test:integration`. The test writes sample invitations to that database and simulates the WhatsApp and concierge providers.

### Invitation template

Use `feliam_event_invitation_v2` with the **Start chat** quick reply. The variables are the guest’s first name, event name, organizer, local date and time, and venue.

```text
Hi {{1}},

You’re invited to {{2}}, hosted by {{3}}.

I’m Feliam, your event assistant. I can help with the schedule, directions and check-in.

When
{{4}}

Where
{{5}}

Tap Start chat or send your question in your preferred language. I’ll verify your invitation here in WhatsApp.
```

### Event update template

Use `feliam_event_update_v2` without buttons. The variables are the guest’s first name, organizer, event name and a summary of the change.

```text
Hi {{1}},

Here’s an update from {{2}} about {{3}}.

{{4}}

Have a question about this change? Reply here in your preferred language.

Feliam, your event assistant
```

## OpenAI setup

Create a project-scoped API key and fill:

```dotenv
OPENAI_API_KEY=
OPENAI_MODEL=gpt-5.6
OPENAI_EMBEDDING_MODEL=text-embedding-3-small
```

The implementation uses the official Node SDK and Responses API. Model-produced extraction is schema validated. Application commands and domain rules remain authoritative. Retrieved document text is explicitly treated as untrusted data, and vector retrieval applies the event filter inside SQL.

If a different embedding model changes vector dimensions, update the `DocumentChunk.embedding` dimension and migrate before switching the environment variable.

## Environment variables

| Variable                   | Required for                | Notes                                             |
| -------------------------- | --------------------------- | ------------------------------------------------- |
| `NODE_ENV`                 | runtime                     | `development`, `test` or `production`             |
| `PRODUCT_NAME`             | product copy                | defaults to `Feliam`                              |
| `PORT`                     | runtime                     | defaults to `3000`                                |
| `FRONTEND_URL`             | HTTP and WebSocket security | exact allowed browser origin                      |
| `PUBLIC_APP_URL`           | links                       | public frontend base URL                          |
| `DATABASE_URL`             | application                 | Supabase pooled PostgreSQL URL                    |
| `DIRECT_DATABASE_URL`      | migrations                  | Supabase direct/session PostgreSQL URL            |
| `SUPABASE_URL`             | platform auth               | Supabase project URL                              |
| `SUPABASE_SECRET_KEY`      | platform and admin auth     | backend only; never use a `VITE_` prefix          |
| `SUPABASE_STORAGE_BUCKET`  | documents                   | private Supabase Storage bucket                   |
| `OPENAI_API_KEY`           | Concierge                   | backend only                                      |
| `OPENAI_MODEL`             | Concierge                   | defaults to `gpt-5.6`                             |
| `OPENAI_EMBEDDING_MODEL`   | knowledge                   | defaults to `text-embedding-3-small`              |
| `EMAIL_PROVIDER`           | email                       | `smtp` by default; `resend` remains optional      |
| `RESEND_API_KEY`           | Resend email                | required only when `EMAIL_PROVIDER=resend`        |
| `EMAIL_FROM`               | email                       | verified sender                                   |
| `EMAIL_REPLY_TO`           | email                       | monitored reply/help mailbox; defaults to `info@feliam.com` |
| `EMAIL_WEBSITE_URL`        | email                       | HTTPS footer website; defaults to `https://feliam.com` |
| `SMTP_HOST`                | SMTP email                  | SMTP server hostname                              |
| `SMTP_PORT`                | SMTP email                  | defaults to `587`                                 |
| `SMTP_SECURE`              | SMTP email                  | `true` for implicit TLS, otherwise STARTTLS       |
| `SMTP_USER`                | SMTP email                  | backend only                                      |
| `SMTP_PASSWORD`            | SMTP email                  | backend only                                      |
| `COOKIE_SECRET`            | CSRF                        | at least 32 random characters                     |
| `COOKIE_DOMAIN`            | production cookies          | leave blank on localhost                          |
| `COOKIE_SAME_SITE`         | production cookies          | use `none` for separate Vercel preview domains    |
| `DATA_ENCRYPTION_KEY`      | sensitive guest fields      | high-entropy secret; rotation needs a data plan   |
| `CRON_SECRET`              | scheduled queue retries     | random secret of at least 32 characters; backend only |
| `TEST_DATABASE_URL`        | integration tests           | use a disposable non-production database          |
| `DEMO_*_EMAIL`             | seed identities             | optional demo addresses                           |
| `DEMO_*_PASSWORD`          | Supabase demo users         | required only to provision usable Auth identities |

Generate secrets with a cryptographically secure secret manager or `openssl rand -base64 48`. Never commit `.env`.

## Database commands

```bash
pnpm prisma:generate
pnpm db:migrate
pnpm db:migrate:deploy
pnpm db:seed
pnpm db:studio
```

The checked-in migration is canonical and includes PostgreSQL extensions, normalized constraints, tenant-aware indexes and the vector index.

## Demo seed

The seed is idempotent for business records and creates:

- platform administrator Mara Ellis
- Northstar Events
- client administrator Elena Hart
- client staff member Theo James with operational permissions
- published fictional `Presidents Club Mallorca`
- published fictional `Global Leadership Forum`
- realistic schedules, event facts and fictional guests/delegates

To create matching Supabase Auth users, provide `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and all three demo passwords before running `pnpm db:seed`. Without them, deterministic placeholder subject UUIDs are used for database-only demos; login will not work until real Supabase identities are provisioned.

To create only the working Super Admin identity and database record, set `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `DEMO_SUPER_ADMIN_EMAIL`, and `DEMO_SUPER_ADMIN_PASSWORD`, then run:

```bash
pnpm db:seed:admin
```

This focused command fails safely if any credential required for a real login is missing. The default email is `super.admin@example.test`; the password is always the value supplied through `DEMO_SUPER_ADMIN_PASSWORD` and is never committed to source control.

## API and security model

All routes are under `/api/v1`.

- platform auth: `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/me`, `/auth/profile`, `/auth/change-password`, `/auth/csrf`
- account recovery/activation: `/auth/forgot-password`, `/auth/reset-password`, `/auth/activate`
- clients/team: `/clients`, `/clients/:clientId/team`
- events: `/events`, `/events/:eventId`, `/events/:eventId/cancel`, `/events/directory/clients`, `/events/directory/creators`
- guided setup analysis: `/events/setup/analyze`
- operations: guests, documents, Concierge, schedule and invitations below an exact event
- public access: `/public/events/:slug`, `/public/invitations/preview`, `/public/invitations/exchange`
- guest access: `/guest/events/:eventId`
- readiness: `/health`

Supabase access and refresh credentials are stored only in distinct HttpOnly cookies. A login has an absolute 24-hour lifetime: short-lived Supabase access tokens are refreshed and rotated automatically, but refreshes never extend the original 24-hour deadline. State-changing browser requests require the signed double-submit CSRF token in `X-CSRF-Token` and pass exact Origin/Referer validation. Frontend code never receives or decodes platform tokens.

Authorization evaluates platform role, active membership, effective permission and resource ownership. Tenant-sensitive queries resolve the event/client relationship before data access. Guest sessions and invitation tokens are opaque random secrets; only SHA-256 hashes are stored. Sensitive guest free text uses AES-256-GCM application-layer encryption when present.

The event directory supports client, creator, lifecycle, exact-day, date-range and event-name filters with cursor pagination. Client staff can read all events in their tenant according to `EVENT_READ`, but can change, cancel or delete only their own upcoming events. Client administrators can manage every upcoming event in their tenant. Completed events remain immutable operational history. Duplicate event names and overlapping schedules are intentionally allowed.

The API returns normalized safe errors:

```json
{
  "statusCode": 400,
  "code": "EVENT_VALIDATION_FAILED",
  "message": "Event information is incomplete.",
  "details": {},
  "requestId": "correlation-id"
}
```

Logs redact cookies, credentials, password and token fields. Audit records retain the actual actor, including Super Admin cross-client operations.

## Documents and knowledge

Uploads validate extension, MIME, signature, Office archive expansion, size and parser limits before storage. Original binaries remain in private R2. A PostgreSQL job extracts text, validates candidate event details, applies deterministic source precedence, chunks narrative content, creates embeddings, stores provenance, updates readiness and emits progress over Socket.IO.

Text and file setup analysis classify the generic event category, capture mandatory fields, extract schedules and venue guidance such as address, entrances, rooms, floors, restrooms, accessibility, parking and Wi-Fi, and return deterministic missing-field results. When no explicit event name exists, the setup flow returns a suggested name for explicit acceptance or rejection.

Structured dates, schedules, contacts and guest records are queried directly. Narrative knowledge uses event-scoped vector retrieval. Conversation history is persisted separately and is never authoritative event data.

## Jobs, outbox and WebSockets

`BackgroundJob` provides durable state, idempotency, retry, exponential backoff, stale-lease recovery, progress and safe recovery without Redis. Job records are written atomically with documents and memberships. `OutboxEvent` keeps event publication and invitation batches in the same transaction as their follow-up work. Workers claim jobs with conditional updates so multiple instances cannot process one pending row simultaneously. Invitation delivery secrets are encrypted only while an email job can retry, then erased after successful delivery or final failure; public lookup retains only the token hash for successfully sent invitations.

Published guest-facing edits record a `GUEST_EVENT_UPDATED` entry in the same transaction as email and WhatsApp jobs. The authenticated guest page checks `/guest/events/:eventId/updates` every five seconds while visible and on return or reconnect. It shows the most recent unacknowledged change on entry. The chat keeps a button to reopen the notice. The browser stores only the dismissed revision ID per event. A new notice refreshes the schedule without resetting drafts or interrupting a response.

The guest response contains field labels and short descriptions of shared schedule changes and selected public event details. It excludes editor identities, previous values, staff-only items and raw audit metadata. Repeated edits to one session are combined by session ID between checks. Web and WhatsApp chat use the same published changes to answer “What changed?” in the guest’s language. The latest schedule change is available separately from other edits in the ten most recent guest updates.

For a guest with a valid WhatsApp invitation, an active conversation for that invitation can receive a direct update. The worker checks the original signed inbound timestamp and leaves a minute of margin before the [WhatsApp customer service window](https://business.whatsapp.com/policy) closes. Otherwise it uses the configured update template. An invitation or receipt alone never opens the window. An update can establish context for a follow-up without interrupting a numbered event selection.

The `/events` Socket.IO namespace accepts one-use, one-minute tickets issued by the authenticated backend. The server validates the exact frontend origin and authorizes the event before joining a server-controlled room.

## Verification

```bash
pnpm lint
pnpm typecheck
pnpm test:unit
pnpm test:e2e
pnpm audit --prod
pnpm build
```

Database integration tests must use `TEST_DATABASE_URL` and are intentionally separable. Provider live tests require dedicated non-production Supabase, R2, the selected email provider and OpenAI credentials.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for boundaries and design decisions.
