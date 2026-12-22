// Runs once, on first initialization, against MONGO_INITDB_DATABASE.
// The API also ensures these indexes at startup (idempotent), so existing
// volumes created before this script are still covered.

db.createCollection("activity_events");

// Per-user activity feed, newest first.
db.activity_events.createIndex(
  { user_id: 1, created_at: -1 },
  { name: "ix_activity_user_created" }
);

// TTL index: MongoDB removes events once expires_at is in the past.
db.activity_events.createIndex(
  { expires_at: 1 },
  { name: "ttl_activity_expiry", expireAfterSeconds: 0 }
);
