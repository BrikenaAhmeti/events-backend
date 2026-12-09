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

Use the **WhatsApp number** field in the guest form or the **WhatsApp number** column in a guest import for numbers guests provided to receive Feliam’s WhatsApp invitations and event updates. Include the international country code. The Guest access page also has **Send existing invitations on WhatsApp** for guests who provided their WhatsApp number after their invitations were created. WhatsApp invitations link to the event page, where guests confirm their name and email to open the web concierge. Guests can reply directly in WhatsApp, send `STOP` to unsubscribe or send `HELP` for the event team’s contact information.

### Test and live setup

1. Apply the database migration to the intended environment and use an HTTPS frontend for `PUBLIC_APP_URL`.
2. In the Meta WhatsApp API setup panel, identify the messaging account and sender phone-number ID. Set the five variables under `WHATSAPP_TEST_` or `WHATSAPP_LIVE_` in `.env.example` for each sender. Select the sender with `WHATSAPP_MODE=test` or `WHATSAPP_MODE=live`. Environment changes in Vercel take effect on a new deployment. [Meta App Dashboard](https://developers.facebook.com/apps) · [Vercel environment variables](https://vercel.com/docs/environment-variables/managing-environment-variables)
3. Use the test token from API Setup for a smoke test and a credential with `whatsapp_business_messaging` for the live sender. In test mode, set `WHATSAPP_TEST_RECIPIENTS` to the international numbers approved for the test sender in Meta, separated by commas. The test mode also restricts messages to these numbers in the backend.
4. Use the app secret for each sender’s Meta app and a random verification token of at least 32 characters. Set the app’s callback URL to `https://<backend-host>/api/v1/webhooks/whatsapp`, verify it with the matching token and subscribe the intended messaging account to the app’s `messages` webhook.
5. Select the approved templates on the sending account. Use the frontend host of that environment in each template’s button URL. The names and language must match the environment variables. For a first test-sender delivery, Meta provides the `hello_world` template in API Setup. [Meta Cloud API setup](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started) · [Meta template approval](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview)

With the approved templates in a test account, publish a sample event, invite an opted-in test guest, scan the QR or open the button link, reply with an event question, then change the venue and check the update. The live sender uses the same flow. The application defaults to `WHATSAPP_MODE=off`.

For an offline delivery check, point `WHATSAPP_TEST_DATABASE_URL` at a migrated local scratch database and run `pnpm test:integration`. The test writes sample invitations to that database and simulates the WhatsApp and concierge providers.

### Event link and QR code

Add a dynamic URL button named **View event** to both templates. Use `<PUBLIC_APP_URL>/e/{{1}}` without a trailing slash on the frontend base URL. For the Feliam frontend, enter `https://feliam.vercel.app/e/{{1}}`. A sample button URL is `https://feliam.vercel.app/e/riverside`, with `riverside` as the variable value if Meta asks for it separately. Use your test frontend host when preparing templates for a separate test environment.

Attach a QR image to the invitation header. The button and QR code both open the same guest page for the event. The backend fills in the event path and generates its QR image when the invitation is sent. [Meta URL buttons and samples](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/components#url-buttons)

### Invitation template

Create `feliam_event_invitation_v1` in English (US) with positional variables and an image header. Upload a sample QR image for review.

```text
Hi {{1}},

{{2}} has invited you to {{3}}.

*When* {{4}}
*Where* {{5}}

Tap View event or scan the QR code for the event details. You can reply here with any questions.
```

Sample body values in order

1. Avery
2. Riverfront Events
3. Riverside Forum
4. Wednesday 12 May 2027 from 09.00 to 17.00 EEST
5. Riverside Conference Centre, 10 River Road

Use **Reply STOP to unsubscribe.** as the footer. Submit the initial invitation as Marketing and follow Meta’s reviewed category.

### Event update template

Use `feliam_event_update_v1` in English (US) with positional variables. Use **Reply STOP to unsubscribe.** as the footer.

```text
Hi {{1}},

{{2}} shared an update for {{3}}.

*What changed*
{{4}}

Tap View event for the latest details.
```

Sample body values in order

1. Avery
2. Riverfront Events
3. Riverside Forum
4. Dinner has moved to River Lounge.

For a cancellation, the last variable reads **The event has been cancelled.** Submit as Utility for updates tied to an existing invitation and follow Meta’s reviewed category. [Meta template categories](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-categorization)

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

Guest-facing edits also record a `GUEST_EVENT_UPDATED` audit entry in the event transaction, independently of email delivery. The guest page checks the authenticated `/guest/events/:eventId/updates` endpoint every five seconds while visible and again on return or reconnect. The response includes only the update ID, event name, timestamp, and changed field labels; editor identity and audit metadata are never exposed. Existing indexed audit storage is used, so this feature needs no database migration, additional service, or public Supabase subscription. The initial page response establishes the current revision, so historical changes are not replayed on reload. New updates show a dismissible banner and refresh event details without invalidating conversation history, resetting drafts, or interrupting a response. Concierge loads current authorized event details for each question, with those details taking precedence over older chat messages and documents.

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
