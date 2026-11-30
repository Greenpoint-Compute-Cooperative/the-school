# Classes at The School

A class marketplace for the building: people find a class, book a seat and pay; teachers apply, get approved, list classes at their own price and get paid. It is a separate Worker in this repo, like `floorplan/` and `sheet/`, meant for its own address (for example `classes.theschool.nyc`). The main site's Worker does not serve this folder (`.assetsignore`).

**Test copy:** https://school-classes-test.jameslbarnes.workers.dev (Stripe sandbox, made-up sample classes and teachers, no email sent; sign-in links appear on the page). Pay with card `4242 4242 4242 4242`.

## What is here

| Folder | What |
| --- | --- |
| `web/` | The pages. Plain HTML, CSS and JavaScript modules, no framework and no build step, using the main site's type and colours. |
| `api/` | One Cloudflare Worker (TypeScript, Hono) with a D1 database. Serves `web/` and handles `/api/*`, `/mcp`, `/llms.txt`. Full endpoint list in `api/README.md`. |
| `scripts/` | Helpers: rebuild the floor-plan data from `floorplan.html`, check every page, try Stripe, set up the test copy. |

## How it works

- **Programs.** Classes belong to programs (three to start: The School, Open Note Labs, NYC Creative AI Forum). Each program has stewards who approve its teachers and classes. Admins can do everything.
- **Teachers** apply to a program. Once approved they get a teacher page and can list one-off classes, a series, or a weekly night, with their own price, size, dates and a room request.
- **Rooms** come from the building's floor plan (`web/data/building.json`, generated from `floorplan.html`). Two classes can't be approved into the same room at the same time.
- **Booking.** A seat is held for 30 minutes while the person pays. No overselling.
- **Money.** Stripe Connect, destination charges: the person pays the School's Stripe account and Stripe sends the teacher's share straight to the teacher's own connected account. The School keeps a fee per program (default 30%), and Stripe's card fee comes out of the School's share. The School never holds a teacher's money. A paid class can't be listed until the teacher has set up payouts.
- **Requests.** Anyone can say "I'd take a class about X" and others can add their name.
- **Agents.** `POST /mcp` is an MCP server (12 tools: browse, check rooms, request a class, apply to teach, book). An agent can hold a seat and hand back a payment link; it can't pay. `/llms.txt` describes the site in plain text and `/api/calendar.ics` is a calendar feed.

## Run it

```sh
cd classes/api
npm install
npm run seed     # local database with sample data
npm run dev      # http://localhost:8791
npm test         # typecheck and 59 tests
```

Payments default to a mock. For the Stripe sandbox, copy `.dev.vars.example` to `.dev.vars` and add a sandbox key.

## Deploy

`api/wrangler.test.jsonc` is the test copy's config. For a real one: create a D1 database, put its id in a config like that one, set the secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `ADMIN_EMAILS`, `APP_URL`), leave `DEV_MODE` off, run the migrations and deploy.

## Not done, or not tested

- **Email is not sent.** Sign-in links, receipts and notices are written to an outbox table. A real copy needs a mail sender before `DEV_MODE` can be turned off.
- **The CRM does not know about classes, and classes do not know about the CRM.** Room conflicts are only checked against other classes here, not against events booked in the CRM.
- **Stripe:** creating teacher accounts, onboarding links, Checkout sessions and the fee split were run against the sandbox. A teacher finishing Stripe's hosted onboarding, refunds, and webhooks arriving from Stripe have only been run against fakes in the tests.
- **No screen yet** for admins to add stewards or edit program text; both work through the API.
- **Room capacities** are blank; class size is whatever the teacher enters.
- Sample data is fictional and marked `SAMPLE` on every page.
