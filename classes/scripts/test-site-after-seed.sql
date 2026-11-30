-- Run after seeding the test site: no made-up admin accounts, and one sample teacher attached to the Stripe sandbox test account.
DELETE FROM users WHERE role = 'admin' AND email LIKE '%@example.com' AND is_sample = 0;
UPDATE instructors SET stripe_account_id = NULL, payouts_enabled = 0 WHERE stripe_account_id LIKE 'acct_mock%';
UPDATE instructors SET stripe_account_id = 'acct_1UhHP70kIXmzokLw', payouts_enabled = 1 WHERE slug = 'pim-lanternby';
