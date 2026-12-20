-- Apply with: npx wrangler d1 migrations apply blog --local (or --remote)
CREATE TABLE posts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	slug TEXT NOT NULL UNIQUE,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE tags (
	post_id INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	PRIMARY KEY (post_id, name)
);
