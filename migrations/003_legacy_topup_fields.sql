-- Preserve the legacy manual top-up request fields on the isolated preview schema.
ALTER TABLE public.rg_virtual_credit_requests
  ADD COLUMN IF NOT EXISTS payment_method text,
  ADD COLUMN IF NOT EXISTS sender_phone text,
  ADD COLUMN IF NOT EXISTS receipt_data text;

ALTER TABLE public.rg_virtual_credit_requests
  ADD CONSTRAINT rg_virtual_credit_payment_method_length
  CHECK (payment_method IS NULL OR length(payment_method) <= 80) NOT VALID;
ALTER TABLE public.rg_virtual_credit_requests
  ADD CONSTRAINT rg_virtual_credit_sender_phone_length
  CHECK (sender_phone IS NULL OR length(sender_phone) <= 24) NOT VALID;
ALTER TABLE public.rg_virtual_credit_requests
  ADD CONSTRAINT rg_virtual_credit_receipt_length
  CHECK (receipt_data IS NULL OR length(receipt_data) <= 2200000) NOT VALID;
