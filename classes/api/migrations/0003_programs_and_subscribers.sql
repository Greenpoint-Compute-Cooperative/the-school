-- Programs say who leads them and what they cover; people can join the mailing list.
ALTER TABLE programs ADD COLUMN led_by TEXT NOT NULL DEFAULT '';
ALTER TABLE programs ADD COLUMN covers TEXT NOT NULL DEFAULT '[]';

CREATE TABLE subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  programs TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'home',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
