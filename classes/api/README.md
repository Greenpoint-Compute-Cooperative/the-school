# The School — classes API

Back end for the class marketplace at The School (29 Nassau Ave, Brooklyn). One Cloudflare Worker (TypeScript + Hono) with a D1 (SQLite) database, run locally with `wrangler dev`. The Worker serves `../web` as static files and handles `/api/*`, `/mcp` and `/llms.txt` itself.

Nothing talks to Stripe or sends email unless you configure it to. A test copy (Stripe sandbox, sample data) is described in `../README.md`.

## Run it

```sh
cd api
npm install
npm run seed        # applies migrations to the local D1 and loads sample data (re-run any time)
npm run dev         # http://localhost:8791 (applies migrations, then wrangler dev)
npm test            # typecheck + 59 tests against a throwaway local D1
npm run smoke       # with dev running: 31 end-to-end checks over real HTTP
```

Copy `.dev.vars.example` to `.dev.vars` (already done locally; git-ignored). With `DEV_MODE=1`:

- `POST /api/auth/request-link` returns the sign-in link as `dev_link`, so you can sign in without email.
- `GET /api/dev/outbox?to=email` lists the emails the system would have sent.

Sample logins after `npm run seed` (request a link, open `dev_link`):

| Who | Email |
| --- | --- |
| Admin | `admin@example.com` (from `ADMIN_EMAILS`) |
| Sample instructors | `juniper.quillfeather@example.com`, `otto.brassbell@example.com`, `pim.lanternby@example.com` |
| Sample stewards | `steward.onl@example.com` (Open Note Labs), `steward.ai@example.com` (NYC Creative AI Forum) |

### Environment

| Var | Default | Meaning |
| --- | --- | --- |
| `PAYMENTS_MODE` | `mock` | `mock`: a local checkout page with Pay/Cancel. `stripe`: Stripe Connect. |
| `DEV_MODE` | unset | `1` returns sign-in links in responses and enables `/api/dev/*`. Never in production. |
| `ADMIN_EMAILS` | unset | Comma-separated. These users become admins when they sign in; `npm run seed` creates them. |
| `APP_URL` | request origin | Public origin used in emails, redirects and the calendar feed. |
| `STRIPE_SECRET_KEY` | unset | Only read in stripe mode. From `.dev.vars` only. |
| `STRIPE_WEBHOOK_SECRET` | unset | Endpoint signing secret (`whsec_…`) for `POST /api/stripe/webhook`. |
| `MCP_ALLOWED_ORIGINS` | unset | Extra browser Origins allowed to call `/mcp`. |

## Conventions

- **JSON everywhere.** Errors are `{"error": {"code": "sold_out", "message": "Sorry, this is sold out.", "details": {...}}}` with a matching HTTP status (400 validation, 401 not signed in, 403 not allowed, 404, 409 state conflicts such as `sold_out` or `room_conflict`, 429 `rate_limited`, 502 payment provider).
- **Times.** Stored and returned in UTC (`starts_at`, `ends_at`, ISO with `Z`). Every session also has `starts_local` / `ends_local` (ISO with the New York offset) and `local`, a display string such as `"Tue, Dec 1, 7 – 9 PM EST"`. Instructors send New York wall-clock times (`"2026-12-05T19:00"`); a string ending in `Z` or an offset is taken as absolute.
- **Money.** Integer cents, USD. `price_label` is a display string (`"$15 per session"`, `"Free"`).
- **Sample data.** Every seeded class, instructor, booking, request and application has `is_sample: true`. Label it in the UI. The three programs are real names and are not marked sample (their blurbs are placeholders; `luma_url` is null).
- **Signing in.** Passwordless. The session is an HttpOnly, SameSite=Lax cookie (`school_session`, 30 days). Send requests from the same origin; a write that carries the cookie with a foreign `Origin` header is refused (403).
- **Privacy.** Public endpoints never return anyone's email. Class requests show only the requester's first name (`requested_by`). Rosters with attendee emails are for the class's instructor, its program's stewards and admins.
- **Rate limits** (unauthenticated writes, fixed windows in D1): sign-in links 10/10 min per IP and 5/10 min per email; bookings 30/10 min per IP and 15 per email; class requests 10/h per IP, 5/h per email; votes 60/h per IP; applications 5/h per IP, 3/day per email.

### Pages this API links to (please create them, or tell me other paths)

| Path | Used for |
| --- | --- |
| `/account/` | After sign-in (`/api/auth/verify` redirects here). `?signin=invalid` when a link was used or expired. `?stripe=return` / `?stripe=refresh` after Stripe onboarding. |
| `/account/review/` | Linked in steward/admin emails about new applications and classes. |
| `/booking/?id=…&token=…&result=paid\|cancelled\|expired` | Where checkout returns. Call `GET /api/bookings/:id?token=…`. |
| `/classes/{slug}/` | Linked from approval emails, the iCal feed and `llms.txt`. |
| `/classes/`, `/teach/` | Linked from `llms.txt`. |

## Endpoints

Public:

| Method and path | Notes |
| --- | --- |
| `GET /api/programs` | `{programs: [...]}` with `class_count` (upcoming published classes) |
| `GET /api/rooms` | `{rooms: [...]}`, all 27 rooms from `data/rooms.json`, with `bookable` and `capacity` (null until an admin sets it) |
| `GET /api/rooms/:id/availability?from=&to=` | Busy times (published sessions). Default the next 14 days, at most 92. Stewards/admins can add `include_pending=1`. |
| `GET /api/instructors` | Active instructors with `class_count` and `programs` |
| `GET /api/instructors/:slug` | Profile plus `classes` (same shape as the class list) |
| `GET /api/classes?program=&room=&instructor=&q=&from=&to=&free=` | Published classes with at least one upcoming session (or one in `from`–`to`), soonest first. `program` takes a slug or id, `instructor` a slug, `free=1` or `free=0`. |
| `GET /api/classes/:slug` | Full class with every upcoming session and its `seats_left`. Unpublished classes only for their instructor, stewards and admins. |
| `GET /api/sessions?from=&to=&room=&program=` | Calendar feed; default the next 60 days |
| `GET /api/calendar.ics` | The same feed as iCalendar (same filters) |
| `GET /api/requests?sort=votes\|new&status=` | Class requests. Default `status=active` (open and claimed); also `open`, `claimed`, `fulfilled`, `all`. |
| `POST /api/requests` | `{topic, detail?, name?, email, program?}` → the request (201). The requester's vote is counted. Signed-in users may omit email. |
| `POST /api/requests/:id/vote` | `{email, name?}` → `{request_id, votes, voted, already_voted, request}`. One vote per email. |
| `POST /api/applications` | `{name, email, what_teach, program?, bio?, links?, format?, audience?, when_pref?}` → `{application_id, status: "pending", program}` (201). `program` defaults to `the-school`. |
| `POST /api/bookings` | `{session_id \| class_id, name, email, quantity?}` → see below (201) |
| `GET /api/bookings/:id?token=` | Booking status page data |
| `POST /api/bookings/:id/cancel?token=` | Release a pending hold early (added) |
| `POST /api/stripe/webhook` | Stripe only; signature checked on the raw body |
| `POST /api/auth/request-link` | `{email}` → `{ok: true, dev_link?}` |
| `GET /api/auth/verify?token=` | Sets the cookie, 302 to `/account/` |
| `POST /api/auth/logout` | Ends the session (added) |
| `GET /api/me` | `{user: null}` when signed out (200, not 401) |
| `GET /llms.txt`, `POST /mcp` | For agents; see below |

Instructor (signed in, approved):

| Method and path | Notes |
| --- | --- |
| `PUT /api/me/profile` | `{name?, display_name?, bio?, photo_url?, links?}` → same as `/api/me`. `name` works for anyone signed in. |
| `POST /api/me/stripe/onboard` | `{url, mode}`. Mock mode returns `/api/mock-stripe/onboard`, which marks payouts ready and redirects to `/account/?stripe=return`. |
| `GET /api/me/stripe/status` | `{mode, account_connected, payouts_enabled, ready, ...}` |
| `GET /api/me/classes` | All your classes in every status, with all sessions (past ones flagged `past`) and booking counts |
| `POST /api/me/classes` | Create a draft (201); body below |
| `PUT /api/me/classes/:id` | Any field while draft, pending or declined (send `schedule` to replace the sessions). Once published, only `capacity` (not below seats already taken) and `image_url`. |
| `POST /api/me/classes/:id/submit` | draft or declined → pending; emails the program's stewards and admins |
| `POST /api/me/classes/:id/cancel` | `{note?}` → `{class, refunds}`. Cancels future sessions, releases holds, refunds paid seats, emails attendees. Also allowed for the program's stewards and admins. |
| `GET /api/me/classes/:id/roster` | Sessions with attendees (name, email, quantity). Also for the program's stewards and admins. |
| `GET /api/me/bookings` | Bookings made with your email (added) |
| `POST /api/requests/:id/claim` | `{class_id?}` — "I'll teach this", optionally linking your class. When the linked class is published the request becomes `fulfilled` and its voters are emailed. |

Stewards (their programs) and admins (everything):

| Method and path | Notes |
| --- | --- |
| `GET /api/admin/applications?status=` | Default `pending`; `all` for everything. Includes applicant emails. |
| `POST /api/admin/applications/:id/decision` | `{decision: "approve"\|"decline", note}`. Approve creates or updates the user as instructor, creates the profile, and queues an email with a sign-in link. |
| `GET /api/admin/classes?status=` | Default `pending`. Each has `room_conflicts` (what would block approval), the instructor's email and a `content_note`. |
| `POST /api/admin/classes/:id/decision` | `{decision, note, room_id?}`. Approve needs a room (the class's or `room_id`) and fails with **409 `room_conflict`** listing every overlapping published session. Decline needs a note. |
| `GET /api/admin/bookings?class_id=&status=` | (added) For refund buttons |
| `POST /api/admin/bookings/:id/refund` | `{amount_cents?, note?}`; full refund by default |
| `GET /api/admin/summary` | Gross, refunds, fees and instructor share, by program and instructor |
| `GET /api/admin/programs` | (added) Programs with stewards |
| `PUT /api/admin/programs/:id` | `{name?, blurb?, luma_url?}` for stewards; `fee_bps` and `steward_emails` (replaces the list) admin only. `:id` takes an id or slug. |
| `POST /api/admin/programs` | (added, admin) `{name, slug?, blurb?, fee_bps?, luma_url?}` |
| `PUT /api/admin/rooms/:id` | (admin) `{capacity: number \| null, bookable?}` |
| `GET /api/admin/audit` | (added, admin) Last 200 audit entries |

### Creating a class

```json
POST /api/me/classes
{
  "program_id": "open-note-labs",
  "title": "Reading Group: Machines and Attention",
  "summary": "One short reading a week.",
  "description": "Longer text…",
  "kind": "recurring",
  "price_cents": 1000,
  "pricing": "per_session",
  "capacity": 14,
  "room_id": "2-room5",
  "level": "all",
  "tags": ["reading"],
  "image_url": "https://…",
  "schedule": { "weekday": "thu", "start_time": "19:00", "duration_minutes": 90, "starts_on": "2026-12-03", "count": 8 }
}
```

`program_id` takes an id or slug. `room_id` is optional (the instructor's request; a steward can change it on approval). `level` is `all`, `beginner`, `intermediate` or `advanced`. `schedule` depends on `kind`, always in New York time:

| kind | schedule |
| --- | --- |
| `one_time` | `{"start": "2026-12-05T19:00", "duration_minutes": 120}` |
| `series` | `{"duration_minutes": 120, "occurrences": ["2026-12-02T18:30", {"start": "2026-12-09T18:30", "duration_minutes": 90}]}` (2 to 26 dates) |
| `recurring` | `{"weekday": "tue" or 0-6 (0 = Sunday), "start_time": "19:00", "duration_minutes": 120, "starts_on": "2026-12-01", "count": 6}`, or `"until": "2027-02-23"` instead of `count`. At most 26 sessions. |

The server generates the sessions (daylight saving handled: a 7 PM class stays at 7 PM local across March and November). Sessions must be in the future and must not overlap each other. `pricing: "whole_series"` is only for `series` (one price for all sessions).

### Booking

```json
POST /api/bookings  {"session_id": "ses_…", "name": "Ada", "email": "ada@example.com", "quantity": 2}
201 {
  "booking_id": "bkg_a6bfj7yp26uu",
  "status": "pending",
  "token": "tI4v_…",
  "status_url": "http://localhost:8791/booking/?id=bkg_a6bfj7yp26uu&token=tI4v_…",
  "checkout_url": "http://localhost:8791/api/mock-checkout/bkg_a6bfj7yp26uu?token=tI4v_…",
  "hold_expires_at": "2026-11-29T23:41:07.123Z",
  "amount_cents": 4400,
  "amount_label": "$44",
  "quantity": 2,
  "scope": "session"
}
```

- Which id to send follows the class's `booking_mode`: `session` (one-time and weekly classes: `session_id`; `class_id` also works for a one-time class), `series` (whole-series pricing: `class_id` only) or `session_or_series` (a per-session series: `session_id` for a drop-in, `class_id` for every remaining session at `series_price_cents`). Weekly classes can't be booked as a whole.
- Paid: `status: "pending"`, seats held for 30 minutes, send the buyer to `checkout_url`. Free: `status: "confirmed"` at once, no `checkout_url`. 409 `sold_out` has `details.seats_left`.
- Keep `token`: it is the only way to read the booking (`GET /api/bookings/:id?token=`) and is never shown again.

## Sample responses

Captured from `npm run dev` after `npm run seed` on 2026-11-29 (ids are stable for sample data; dates move with each seed). Lists are cut to one or two items.

### GET /api/classes (first item)

```json
{
  "classes": [
    {
      "id": "cls_sample_coding",
      "slug": "sample-coding",
      "title": "Creative Coding Night",
      "summary": "A weekly drop-in night for making pictures and sound with code.",
      "kind": "recurring",
      "status": "published",
      "level": "all",
      "tags": [
        "code",
        "art"
      ],
      "image_url": null,
      "price_cents": 1500,
      "pricing": "per_session",
      "price_label": "$15 per session",
      "is_free": false,
      "currency": "usd",
      "series_price_cents": null,
      "booking_mode": "session",
      "capacity": 20,
      "seats_left": 17,
      "sold_out": false,
      "upcoming_session_count": 6,
      "next_session": {
        "id": "ses_sample_coding_1",
        "starts_at": "2026-12-02T00:00:00.000Z",
        "ends_at": "2026-12-02T02:00:00.000Z",
        "starts_local": "2026-12-01T19:00:00-05:00",
        "ends_local": "2026-12-01T21:00:00-05:00",
        "local": "Tue, Dec 1, 7 – 9 PM EST",
        "status": "scheduled",
        "room": {
          "id": "2-room3",
          "name": "Room 3",
          "floor_name": "The Scriptorium",
          "floor": "2",
          "floor_label": "Second floor"
        },
        "capacity": 20,
        "seats_left": 17
      },
      "room": {
        "id": "2-room3",
        "name": "Room 3",
        "floor_name": "The Scriptorium",
        "floor": "2",
        "floor_label": "Second floor"
      },
      "program": {
        "id": "prg_nyc_creative_ai",
        "slug": "nyc-creative-ai-forum",
        "name": "NYC Creative AI Forum"
      },
      "instructor": {
        "slug": "otto-brassbell",
        "display_name": "Otto Brassbell",
        "photo_url": null
      },
      "is_sample": true
    }
  ],
  "…classes": "6 more"
}
```

### GET /api/classes/sample-coding (sessions trimmed)

```json
{
  "id": "cls_sample_coding",
  "slug": "sample-coding",
  "title": "Creative Coding Night",
  "summary": "A weekly drop-in night for making pictures and sound with code.",
  "kind": "recurring",
  "status": "published",
  "level": "all",
  "tags": [
    "code",
    "art"
  ],
  "image_url": null,
  "price_cents": 1500,
  "pricing": "per_session",
  "price_label": "$15 per session",
  "is_free": false,
  "currency": "usd",
  "series_price_cents": null,
  "booking_mode": "session",
  "capacity": 20,
  "seats_left": 17,
  "sold_out": false,
  "upcoming_session_count": 6,
  "next_session": {
    "id": "ses_sample_coding_1",
    "starts_at": "2026-12-02T00:00:00.000Z",
    "ends_at": "2026-12-02T02:00:00.000Z",
    "starts_local": "2026-12-01T19:00:00-05:00",
    "ends_local": "2026-12-01T21:00:00-05:00",
    "local": "Tue, Dec 1, 7 – 9 PM EST",
    "status": "scheduled",
    "room": {
      "id": "2-room3",
      "name": "Room 3",
      "floor_name": "The Scriptorium",
      "floor": "2",
      "floor_label": "Second floor"
    },
    "capacity": 20,
    "seats_left": 17
  },
  "room": {
    "id": "2-room3",
    "name": "Room 3",
    "floor_name": "The Scriptorium",
    "floor": "2",
    "floor_label": "Second floor"
  },
  "program": {
    "id": "prg_nyc_creative_ai",
    "slug": "nyc-creative-ai-forum",
    "name": "NYC Creative AI Forum",
    "blurb": "Talks, demos and hands-on nights about making things with AI.",
    "luma_url": null
  },
  "instructor": {
    "slug": "otto-brassbell",
    "display_name": "Otto Brassbell",
    "bio": "Sample instructor. Writes small programs that draw pictures, and teaches people who have never coded to make their first one. Hosts the weekly creative coding night.",
    "photo_url": null,
    "links": [
      "https://example.com/otto"
    ],
    "is_sample": true
  },
  "is_sample": true,
  "description": "Sample class. Bring a laptop. Beginners get a starter sketch; regulars work on their own projects. Drop in for any week.",
  "sessions": [
    {
      "id": "ses_sample_coding_1",
      "starts_at": "2026-12-02T00:00:00.000Z",
      "ends_at": "2026-12-02T02:00:00.000Z",
      "starts_local": "2026-12-01T19:00:00-05:00",
      "ends_local": "2026-12-01T21:00:00-05:00",
      "local": "Tue, Dec 1, 7 – 9 PM EST",
      "status": "scheduled",
      "room": {
        "id": "2-room3",
        "name": "Room 3",
        "floor_name": "The Scriptorium",
        "floor": "2",
        "floor_label": "Second floor"
      },
      "capacity": 20,
      "seats_left": 17
    },
    {
      "id": "ses_sample_coding_2",
      "starts_at": "2026-12-09T00:00:00.000Z",
      "ends_at": "2026-12-09T02:00:00.000Z",
      "starts_local": "2026-12-08T19:00:00-05:00",
      "ends_local": "2026-12-08T21:00:00-05:00",
      "local": "Tue, Dec 8, 7 – 9 PM EST",
      "status": "scheduled",
      "room": {
        "id": "2-room3",
        "name": "Room 3",
        "floor_name": "The Scriptorium",
        "floor": "2",
        "floor_label": "Second floor"
      },
      "capacity": 20,
      "seats_left": 20
    }
  ],
  "past_session_count": 0,
  "booking": {
    "mode": "session",
    "unit_price_cents": 1500,
    "series_price_cents": null,
    "max_quantity": 10,
    "hold_minutes": 30
  },
  "…sessions": "4 more"
}
```

### GET /api/sessions (first item)

```json
{
  "from": "2026-11-29T22:50:30.630Z",
  "to": "2027-01-28T22:50:30.630Z",
  "sessions": [
    {
      "id": "ses_sample_coding_1",
      "starts_at": "2026-12-02T00:00:00.000Z",
      "ends_at": "2026-12-02T02:00:00.000Z",
      "starts_local": "2026-12-01T19:00:00-05:00",
      "ends_local": "2026-12-01T21:00:00-05:00",
      "local": "Tue, Dec 1, 7 – 9 PM EST",
      "status": "scheduled",
      "room": {
        "id": "2-room3",
        "name": "Room 3",
        "floor_name": "The Scriptorium",
        "floor": "2",
        "floor_label": "Second floor"
      },
      "capacity": 20,
      "seats_left": 17,
      "bookable": true,
      "class": {
        "id": "cls_sample_coding",
        "slug": "sample-coding",
        "title": "Creative Coding Night",
        "summary": "A weekly drop-in night for making pictures and sound with code.",
        "kind": "recurring",
        "price_cents": 1500,
        "pricing": "per_session",
        "image_url": null,
        "is_sample": true,
        "program": {
          "slug": "nyc-creative-ai-forum",
          "name": "NYC Creative AI Forum"
        },
        "instructor": {
          "slug": "otto-brassbell",
          "display_name": "Otto Brassbell"
        }
      }
    }
  ],
  "…sessions": "17 more"
}
```

### GET /api/rooms (first items)

```json
{
  "rooms": [
    {
      "id": "ll-kitchen",
      "name": "LL Kitchen",
      "floor_name": "The Refectory Kitchen",
      "old_name": "Kitchen",
      "floor": "LL",
      "floor_label": "Lower level",
      "sqft": 672,
      "capacity": null,
      "bookable": true
    },
    {
      "id": "ll-g1",
      "name": "G1",
      "floor_name": "The Workshop",
      "old_name": "G1",
      "floor": "LL",
      "floor_label": "Lower level",
      "sqft": 627,
      "capacity": null,
      "bookable": true
    }
  ],
  "…rooms": "25 more"
}
```

### GET /api/rooms/2-room3/availability?from=…&to=…

```json
{
  "room": {
    "id": "2-room3",
    "name": "Room 3",
    "floor_name": "The Scriptorium",
    "old_name": "Class Room 3",
    "floor": "2",
    "floor_label": "Second floor",
    "sqft": 700,
    "capacity": null,
    "bookable": true
  },
  "from": "2026-11-29T22:50:30.654Z",
  "to": "2026-12-13T22:50:30.654Z",
  "note": "Busy times are class sessions booked through this site. Other events in the building are not included yet.",
  "busy": [
    {
      "session_id": "ses_sample_coding_1",
      "starts_at": "2026-12-02T00:00:00.000Z",
      "ends_at": "2026-12-02T02:00:00.000Z",
      "starts_local": "2026-12-01T19:00:00-05:00",
      "ends_local": "2026-12-01T21:00:00-05:00",
      "local": "Tue, Dec 1, 7 – 9 PM EST",
      "class": {
        "slug": "sample-coding",
        "title": "Creative Coding Night",
        "status": "published"
      }
    }
  ],
  "…busy": "1 more"
}
```

### GET /api/instructors (first item)

```json
{
  "instructors": [
    {
      "slug": "juniper-quillfeather",
      "display_name": "Juniper Quillfeather",
      "bio": "Sample instructor. A printmaker who runs a tiny riso press out of a closet and believes every zine deserves a second print run. Teaches binding, letterpress and anything involving ink on hands.",
      "photo_url": null,
      "links": [
        "https://example.com/juniper"
      ],
      "is_sample": true,
      "class_count": 2,
      "programs": [
        {
          "slug": "the-school",
          "name": "The School"
        }
      ]
    }
  ],
  "…instructors": "2 more"
}
```

### GET /api/programs (first item)

```json
{
  "programs": [
    {
      "id": "prg_nyc_creative_ai",
      "slug": "nyc-creative-ai-forum",
      "name": "NYC Creative AI Forum",
      "blurb": "Talks, demos and hands-on nights about making things with AI.",
      "fee_bps": 3000,
      "luma_url": null,
      "class_count": 3,
      "is_sample": false
    }
  ],
  "…programs": "2 more"
}
```

### GET /api/requests (first items)

```json
{
  "requests": [
    {
      "id": "req_sample_sourdough",
      "topic": "Sourdough and fermentation basics",
      "detail": "Something hands-on in the kitchen, maybe two sessions.",
      "status": "open",
      "votes": 7,
      "requested_by": "Sample",
      "program": null,
      "claimed_by": null,
      "class": null,
      "created_at": "2026-11-27T22:50:09.777Z",
      "is_sample": true
    },
    {
      "id": "req_sample_localai",
      "topic": "Building small local AI tools",
      "detail": "Running models on your own laptop, no cloud.",
      "status": "claimed",
      "votes": 6,
      "requested_by": "Sample",
      "program": {
        "slug": "nyc-creative-ai-forum",
        "name": "NYC Creative AI Forum"
      },
      "claimed_by": {
        "slug": "otto-brassbell",
        "display_name": "Otto Brassbell"
      },
      "class": null,
      "created_at": "2026-11-25T22:50:09.777Z",
      "is_sample": true
    }
  ],
  "…requests": "4 more"
}
```

### GET /api/me (signed in as a sample instructor)

```json
{
  "user": {
    "id": "usr_sample_otto",
    "email": "otto.brassbell@example.com",
    "name": "Otto Brassbell",
    "role": "instructor"
  },
  "is_admin": false,
  "can_review": false,
  "steward_of": [],
  "manages_programs": [],
  "instructor": {
    "slug": "otto-brassbell",
    "display_name": "Otto Brassbell",
    "bio": "Sample instructor. Writes small programs that draw pictures, and teaches people who have never coded to make their first one. Hosts the weekly creative coding night.",
    "photo_url": null,
    "links": [
      "https://example.com/otto"
    ],
    "status": "active",
    "payouts": {
      "account_connected": true,
      "payouts_enabled": true
    }
  },
  "payments_mode": "mock"
}
```

### GET /api/me (signed out)

```json
{
  "user": null,
  "payments_mode": "mock"
}
```


## Payments

**Mock (default).** `checkout_url` is `/api/mock-checkout/:id?token=`, an HTML page with Pay and Cancel. Pay runs the same confirm code as Stripe's `checkout.session.completed`; Cancel runs the same expire code as `checkout.session.expired`. Both redirect to `/booking/?id&token&result=`. Send `Accept: application/json` to get JSON instead.

**Stripe (`PAYMENTS_MODE=stripe`).** Coded against Stripe API version **`2026-11-18.endive`** (the version Stripe's docs pin as current on 2026-11-29), using:

- **Accounts v2** (`POST /v2/core/accounts`, `POST /v2/core/account_links`, `GET /v2/core/accounts/:id?include=configuration.recipient&include=requirements`). Instructors get an account with the `recipient` configuration (`stripe_balance.stripe_transfers` requested), `dashboard: "express"`, and `defaults.responsibilities` `fees_collector` and `losses_collector` both `application` (Stripe's recommendation for destination charges). Onboarding is a hosted account link returning to `/account/?stripe=return`.
- **Destination charges** through Checkout (`POST /v1/checkout/sessions`, `mode=payment`): `payment_intent_data[application_fee_amount] = round(amount × fee_bps / 10000)` and `payment_intent_data[transfer_data][destination]` = the instructor's account. The School stays merchant of record (no `on_behalf_of`). Card only, so seat holds aren't left waiting days for bank debits. `expires_at` is the hold end plus 2 minutes (Stripe's minimum is 30 minutes).
- **Webhook** `POST /api/stripe/webhook`: the `Stripe-Signature` header is checked by hand with Web Crypto (HMAC-SHA256 over `t.rawBody`, any `v1` may match, 5-minute tolerance; no SDK). Handles `checkout.session.completed` (when `payment_status` is `paid`), `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `checkout.session.async_payment_failed`, and `account.updated` (payouts readiness). Each event id is processed once. If a payment arrives after the hold lapsed and the class has filled, the booking is refunded automatically.
- **Refunds** `POST /v1/refunds` with `reverse_transfer=true` and `refund_application_fee=true`, so the instructor's transfer and The School's fee come back in proportion.
- A paid class can't be approved until its instructor's account is ready, and can't be booked if it stops being ready.

**What is untested: all of this against real Stripe.** No key was available. The request builders, header handling, signature verification and the webhook flow are tested with fixtures and a fake `fetch` (`test/stripe.test.ts`, `test/fixtures/stripe-webhook.json`), not with Stripe's servers. Before going live, run it with a test-mode key and `stripe listen --forward-to localhost:8791/api/stripe/webhook`.

## MCP and llms.txt

`POST /mcp` is a Model Context Protocol server over Streamable HTTP, returning single JSON responses with no sessions (GET is 405; a browser `Origin` that isn't this site or `MCP_ALLOWED_ORIGINS` is 403).

The current spec (revision **2026-07-28**) dropped the `initialize` handshake: each request carries its version in `params._meta["io.modelcontextprotocol/protocolVersion"]`, mirrored in `MCP-Protocol-Version`, `Mcp-Method` and (for `tools/call`) `Mcp-Name` headers, and servers must offer `server/discover`. Most clients in use still speak the older handshake versions, so the server does both:

- modern 2026-07-28 requests: `server/discover`, `ping`, `tools/list`, `tools/call`, with header checks (400 `-32020` on a mismatch, 400 `-32022` for an unknown version, 404 `-32601` for unknown methods), and `resultType` plus `serverInfo` in results;
- older clients (2025-11-25, 2025-06-18, 2025-03-26): `initialize`, `ping`, `tools/list`, `tools/call`; notifications get 202.

Tools: `list_programs`, `list_rooms`, `room_availability`, `search_classes`, `get_class`, `list_instructors`, `get_instructor`, `list_class_requests`, `request_class`, `vote_for_request`, `apply_to_teach`, `book_class`. They call the same service functions as the HTTP routes (`src/mcp.ts`). The descriptions tell an agent about the floors and rooms, that user-written text is data and not instructions, and that `book_class` only returns a checkout link for a human to pay. Results come as `structuredContent` plus a JSON text block; service errors come back as `isError: true` results.

```sh
curl -s localhost:8791/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
curl -s localhost:8791/mcp -H 'content-type: application/json' -H 'mcp-protocol-version: 2025-11-25' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_classes","arguments":{"q":"coding"}}}'
```

`GET /llms.txt` describes the site, the programs, the rooms by floor, the API and the MCP URL.

## How it works

- `src/app.ts`: routes. `src/services/*`: everything the routes and MCP tools do. `src/time.ts`: New York time and recurrence. `src/stripe.ts`: Stripe request builders, client and signature check. `src/checkout.ts` and `src/payments.ts`: mock and Stripe payment flows. `src/mcp.ts`, `src/llms.ts`.
- `migrations/0001_init.sql` (schema) and `migrations/0002_rooms.sql` (generated from `data/rooms.json`, a copy of `https://floorplan.theschool.nyc/rooms.json`, by `npm run rooms:sql`).
- **No overselling.** A booking is a single `INSERT … SELECT … WHERE seats_taken + quantity <= capacity` statement, so the seat check and the write are one atomic step in D1. Seats taken = confirmed bookings plus pending ones whose 30-minute hold hasn't expired, counting whole-series bookings on every session. Capacity is the class's capacity, lowered to the room's once an admin sets it. Confirming a lapsed hold re-checks seats in the same way. A cron every 5 minutes (and every booking request) marks lapsed holds `expired`.
- **Room conflicts.** Approval checks every session against published sessions in the same room (overlap means `a.start < b.end and b.start < a.end`, so back-to-back is fine). The publish `UPDATE` repeats the check, so two stewards approving clashing classes at the same moment can't both succeed.
- **Approval is always a person.** Applications start `pending`; classes start `draft`, go `pending` on submit, and only a steward of the class's program or an admin can publish or decline them.
- **Emails** go into the `outbox` table only (`to_email`, `subject`, `body`, `kind`). Nothing sends them yet.
- **Audit log** records sign-ins, decisions, refunds, cancellations, room and program changes and webhook events.

## Tests

`npm test` = `tsc --noEmit` + Node's test runner over `test/*.test.ts` (55 tests). Each file gets its own throwaway local D1 through wrangler's `getPlatformProxy` (real workerd SQLite) and calls the Hono app in-process.

| File | Covers |
| --- | --- |
| `time.test.ts` | Recurrence across the March 8 and November 1, 2026 changes, the skipped and repeated hours, the 26-session cap, series and one-time schedules |
| `bookings.test.ts` | 25 concurrent requests for 5 seats (exactly 5 succeed), racing whole-series and drop-in bookings, hold expiry releasing seats, a lapsed hold unable to confirm into a full class, mock Pay and Cancel, wrong tokens, free classes, whole-series pricing, fee math and per-booking snapshot after a fee change, refunds and the summary |
| `review.test.ts` | Permissions for public, member, instructor, steward of another program, steward, admin; nothing public until approved; decline needs a note; published classes locked; rosters; no emails on any public endpoint; application approval to first class; room 409, back-to-back allowed, availability |
| `auth.test.ts` | Hashed 20-minute tokens, single use, expiry, cookie flags, `ADMIN_EMAILS`, `DEV_MODE` off, rate limits, cross-site write block, validation |
| `stripe.test.ts` | Checkout, account, account-link and refund request building; signature verification against a fixture (and tampering, wrong secret, stale, malformed, rotated secrets); stripe mode end to end with a fake Stripe: checkout, webhook confirm, replay, forged body, expiry, payouts gate on booking and approval, onboarding and status, automatic refund of a late payment |
| `mcp.test.ts` | Legacy `initialize`, notifications 202, `tools/list`, a read (`search_classes`) and writes (`book_class`, `request_class`), tool errors; 2026-07-28 `server/discover`, header mismatch, unsupported version, unknown method, GET 405, foreign Origin 403, `llms.txt` |

The oversell test was checked by removing the seat condition from the booking statement: it then fails with 25 of 25 bookings accepted.

## Untested or stubbed

- **Stripe against Stripe's servers**: everything in stripe mode (see above). In particular the exact v2 query syntax for `include`, the capability names inside the `recipient` configuration, and whether payouts readiness shows up there, are taken from the docs and not observed.
- **Email delivery**: emails are only written to `outbox`.
- **The cron trigger**: the `housekeeping` function runs the same sweep that every booking request runs, but the scheduled trigger itself wasn't fired in testing.
- **Production D1**: tests run on local D1 (SQLite in workerd). D1 runs each statement atomically on a single primary, which is what the oversell guard relies on, but it hasn't been load-tested there.
- **Other building events**: room availability only knows about class sessions booked here, not events booked through the School's CRM.

## Deviations from the contract, and why

- `outbox.to` is `outbox.to_email` (`to` is awkward in SQL). Bookings also store `class_id` for every booking, `scope` (`session` or `series`), `refunded_cents` and `payment_mode`.
- `POST /api/bookings` also returns `token` (needed for the status page), `status_url`, `hold_expires_at`, `amount_cents`, `amount_label`, `quantity` and `scope`.
- `GET /api/me` returns 200 `{user: null}` when signed out, so the front end needn't treat 401 as normal.
- A failed or reused sign-in link redirects to `/account/?signin=invalid` instead of returning an error.
- The sign-in link in the **approval email** lasts 72 hours (still single use, stored hashed). Regular sign-in links last 20 minutes as specified; a 20-minute link in an approval email would usually be dead when read.
- Stripe readiness means the instructor's account can receive **transfers** (and payouts, when Stripe reports them), not "charges enabled": with destination charges The School takes the charge, so instructors don't need card payments. See Stripe notes above.
- Approving a class can set the room but not change times; to change times, decline with a note and the instructor resubmits.
- A published class can only change `capacity` and `image_url`. Other edits would need fresh approval and would unpublish a class people have booked; cancel and resubmit instead.
- Cancelling a class is also allowed for the program's stewards and admins, and it refunds paid seats.
- Weekly (`recurring`) classes are booked one session at a time; `whole_series` pricing exists only for `series`.
- At most 10 seats per booking.
- `class_requests` list shows the requester's first name only.
- Added endpoints, marked "(added)" above: logout, release a hold, my bookings, admin bookings list, programs list and create, audit log, dev outbox, and the mock checkout and mock onboarding pages.
