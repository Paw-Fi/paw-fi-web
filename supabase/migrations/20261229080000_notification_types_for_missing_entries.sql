-- Two notifications for people whose transactions do not arrive although they
-- expect them to: a bank that wants a new sign-in, and an email import that is
-- about to expire without its review.
--
-- On their own, because a new enum value cannot be used in the transaction that
-- adds it. 20261229080100 decides when they are sent.
--
-- Rollback: none needed; an unused value does nothing.

alter type public.notification_event_type add value if not exists 'bank_sign_in_required';
alter type public.notification_event_type add value if not exists 'email_import_review_expiring';
