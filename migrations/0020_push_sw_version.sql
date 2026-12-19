-- The service worker version a signed-in page reported with its push subscription. NULL means unknown or older.
ALTER TABLE staging_push_subscriptions ADD COLUMN sw_version TEXT;
