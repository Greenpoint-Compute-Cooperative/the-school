-- The School class marketplace: initial schema. All times are UTC ISO-8601 strings (toISOString()).

CREATE TABLE programs (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  blurb TEXT NOT NULL DEFAULT '',
  fee_bps INTEGER NOT NULL DEFAULT 3000 CHECK (fee_bps BETWEEN 0 AND 10000),
  luma_url TEXT,
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'instructor', 'admin')),
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE program_stewards (
  program_id TEXT NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (program_id, user_id)
);

CREATE TABLE instructors (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  photo_url TEXT,
  links TEXT NOT NULL DEFAULT '[]',
  stripe_account_id TEXT,
  payouts_enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX instructors_stripe ON instructors(stripe_account_id);

CREATE TABLE applications (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  program_id TEXT NOT NULL REFERENCES programs(id),
  bio TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '[]',
  what_teach TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT '',
  when_pref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
  decided_by TEXT REFERENCES users(id),
  decision_note TEXT,
  decided_at TEXT,
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX applications_status ON applications(status, program_id);

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  floor_name TEXT NOT NULL,
  old_name TEXT,
  floor TEXT NOT NULL,
  sqft INTEGER,
  capacity INTEGER CHECK (capacity IS NULL OR capacity > 0),
  bookable INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE classes (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  instructor_id TEXT NOT NULL REFERENCES users(id),
  program_id TEXT NOT NULL REFERENCES programs(id),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('one_time', 'series', 'recurring')),
  price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  pricing TEXT NOT NULL DEFAULT 'per_session' CHECK (pricing IN ('per_session', 'whole_series')),
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  room_id TEXT REFERENCES rooms(id),
  level TEXT NOT NULL DEFAULT 'all',
  tags TEXT NOT NULL DEFAULT '[]',
  image_url TEXT,
  schedule TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending', 'published', 'declined', 'cancelled')),
  decided_by TEXT REFERENCES users(id),
  decision_note TEXT,
  decided_at TEXT,
  submitted_at TEXT,
  published_at TEXT,
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX classes_status ON classes(status, program_id);
CREATE INDEX classes_instructor ON classes(instructor_id);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  room_id TEXT REFERENCES rooms(id),
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
  CHECK (ends_at > starts_at)
);
CREATE INDEX sessions_class ON sessions(class_id, starts_at);
CREATE INDEX sessions_room ON sessions(room_id, starts_at);
CREATE INDEX sessions_time ON sessions(starts_at);

-- A booking is for one session (scope 'session') or every session of a series (scope 'series', session_id NULL).
CREATE TABLE bookings (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(id),
  session_id TEXT REFERENCES sessions(id),
  scope TEXT NOT NULL CHECK (scope IN ('session', 'series')),
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),
  fee_bps INTEGER NOT NULL,
  refunded_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'cancelled', 'refunded', 'expired')),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('free', 'mock', 'stripe')),
  stripe_checkout_id TEXT,
  stripe_payment_intent TEXT,
  checkout_url TEXT,
  hold_expires_at TEXT,
  token_hash TEXT NOT NULL,
  note TEXT,
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  confirmed_at TEXT,
  cancelled_at TEXT,
  refunded_at TEXT,
  CHECK ((scope = 'session' AND session_id IS NOT NULL) OR (scope = 'series' AND session_id IS NULL))
);
CREATE INDEX bookings_session ON bookings(session_id, status);
CREATE INDEX bookings_class ON bookings(class_id, status);
CREATE INDEX bookings_email ON bookings(email);
CREATE INDEX bookings_pending ON bookings(status, hold_expires_at);
CREATE UNIQUE INDEX bookings_checkout ON bookings(stripe_checkout_id) WHERE stripe_checkout_id IS NOT NULL;

CREATE TABLE class_requests (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  requester_email TEXT NOT NULL,
  requester_name TEXT NOT NULL DEFAULT '',
  program_id TEXT REFERENCES programs(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'fulfilled')),
  claimed_by TEXT REFERENCES users(id),
  class_id TEXT REFERENCES classes(id),
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX class_requests_status ON class_requests(status);

CREATE TABLE request_votes (
  request_id TEXT NOT NULL REFERENCES class_requests(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (request_id, email)
);

CREATE TABLE auth_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('signin', 'invite')),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE web_sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT,
  actor_email TEXT,
  via TEXT,
  action TEXT NOT NULL,
  subject_type TEXT,
  subject_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE TABLE stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at TEXT NOT NULL
);
