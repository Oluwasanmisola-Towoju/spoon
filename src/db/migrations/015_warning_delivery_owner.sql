-- Recover a delivery's result if the worker stops after confirming its POST.
ALTER TABLE pull_request_warnings ADD COLUMN sending_delivery_id text;
