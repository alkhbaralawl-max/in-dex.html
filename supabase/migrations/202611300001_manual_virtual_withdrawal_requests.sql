-- Production migration: manual review for virtual-credit withdrawal requests.
-- This creates no payment gateway and does not send or receive real money.
begin;

create table if not exists public.virtual_withdrawal_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.app_users(id) on delete restrict,
  amount numeric(14,2) not null check (amount > 0 and amount <= 10000000),
  phone_last4 text not null check (phone_last4 ~ '^[0-9]{4}$'),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  idempotency_key text not null,
  reviewed_by uuid references public.app_users(id) on delete restrict,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint virtual_withdrawal_requests_user_idempotency_key unique (user_id,idempotency_key)
);

create index if not exists virtual_withdrawal_requests_queue_idx
  on public.virtual_withdrawal_requests(status,created_at desc);
create index if not exists virtual_withdrawal_requests_user_created_idx
  on public.virtual_withdrawal_requests(user_id,created_at desc);

alter table public.virtual_withdrawal_requests enable row level security;
revoke all on table public.virtual_withdrawal_requests from public, anon, authenticated;
grant all on table public.virtual_withdrawal_requests to service_role;

create or replace function public.create_virtual_withdrawal_request(
  p_user_id uuid,
  p_amount numeric,
  p_phone_number text,
  p_idempotency_key text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_wallet public.wallets%rowtype;
  v_request public.virtual_withdrawal_requests%rowtype;
  v_amount numeric(14,2);
  v_after numeric(14,2);
begin
  if p_user_id is null or p_amount is null or p_amount <= 0 or p_amount > 10000000
     or p_phone_number is null or p_phone_number !~ '^[0-9]{6,20}$'
     or p_idempotency_key is null or length(p_idempotency_key) < 12 or length(p_idempotency_key) > 100 then
    raise exception 'invalid_virtual_withdrawal_request' using errcode='22023';
  end if;
  v_amount := round(p_amount,2);

  if not exists (
    select 1 from public.app_users
    where id=p_user_id and role='player' and status='active'
  ) then
    raise exception 'account_unavailable';
  end if;

  select * into v_wallet
  from public.wallets
  where user_id=p_user_id
  for update;
  if not found then raise exception 'wallet_unavailable'; end if;

  select * into v_request
  from public.virtual_withdrawal_requests
  where user_id=p_user_id and idempotency_key=p_idempotency_key;
  if found then
    return jsonb_build_object(
      'ok',true,'duplicate',true,'request_id',v_request.id,
      'amount',v_request.amount,'status',v_request.status,'balance',v_wallet.balance
    );
  end if;

  if v_wallet.balance < v_amount then raise exception 'insufficient_virtual_balance'; end if;
  v_after := round(v_wallet.balance-v_amount,2);

  insert into public.virtual_withdrawal_requests(user_id,amount,phone_last4,status,idempotency_key)
  values(p_user_id,v_amount,right(p_phone_number,4),'pending',p_idempotency_key)
  returning * into v_request;

  update public.wallets
  set balance=v_after,updated_at=now()
  where user_id=p_user_id;

  insert into public.wallet_ledger(
    user_id,event_type,amount_delta,balance_before,balance_after,
    reference_type,reference_id,idempotency_key,metadata
  ) values (
    p_user_id,'virtual_withdrawal_pending',-v_amount,
    v_wallet.balance,v_after,'virtual_withdrawal_request',v_request.id::text,
    'virtual_withdrawal_request:'||p_idempotency_key,
    jsonb_build_object('status','pending','phone_last4',right(p_phone_number,4),'virtual_only',true)
  );

  insert into public.audit_logs(actor_user_id,target_user_id,action,entity_type,entity_id,details)
  values (
    p_user_id,p_user_id,'virtual_withdrawal.requested','virtual_withdrawal_request',
    v_request.id::text,jsonb_build_object('amount',v_amount,'status','pending','phone_last4',right(p_phone_number,4))
  );

  return jsonb_build_object(
    'ok',true,'duplicate',false,'request_id',v_request.id,
    'amount',v_amount,'status','pending','balance',v_after
  );
end;
$fn$;

create or replace function public.admin_review_virtual_withdrawal_request(
  p_actor_user_id uuid,
  p_request_id uuid,
  p_approve boolean
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_request public.virtual_withdrawal_requests%rowtype;
  v_wallet public.wallets%rowtype;
  v_after numeric(14,2);
  v_status text;
begin
  if not exists (
    select 1 from public.app_users
    where id=p_actor_user_id and role='admin' and status='active'
  ) then raise exception 'admin_required'; end if;

  select * into v_request
  from public.virtual_withdrawal_requests
  where id=p_request_id
  for update;
  if not found then raise exception 'withdrawal_request_not_found'; end if;
  if v_request.status<>'pending' then raise exception 'request_already_reviewed'; end if;

  select * into v_wallet
  from public.wallets
  where user_id=v_request.user_id
  for update;
  if not found then raise exception 'wallet_unavailable'; end if;

  if p_approve then
    v_status := 'approved';
    v_after := v_wallet.balance;
  else
    v_status := 'rejected';
    v_after := round(v_wallet.balance+v_request.amount,2);
    update public.wallets
    set balance=v_after,updated_at=now()
    where user_id=v_request.user_id;

    insert into public.wallet_ledger(
      user_id,event_type,amount_delta,balance_before,balance_after,
      reference_type,reference_id,idempotency_key,metadata
    ) values (
      v_request.user_id,'virtual_withdrawal_refund',v_request.amount,
      v_wallet.balance,v_after,'virtual_withdrawal_request',v_request.id::text,
      'virtual_withdrawal_refund:'||v_request.id::text,
      jsonb_build_object('status','rejected','virtual_only',true)
    );
  end if;

  update public.virtual_withdrawal_requests
  set status=v_status,reviewed_by=p_actor_user_id,reviewed_at=now()
  where id=v_request.id;

  insert into public.audit_logs(actor_user_id,target_user_id,action,entity_type,entity_id,details)
  values (
    p_actor_user_id,v_request.user_id,
    case when p_approve then 'virtual_withdrawal.approved' else 'virtual_withdrawal.rejected' end,
    'virtual_withdrawal_request',v_request.id::text,
    jsonb_build_object('amount',v_request.amount,'status',v_status,'balance_after',v_after)
  );

  return jsonb_build_object(
    'ok',true,'request_id',v_request.id,'status',v_status,
    'amount',v_request.amount,'balance',v_after
  );
end;
$fn$;

revoke all on function public.create_virtual_withdrawal_request(uuid,numeric,text,text) from public, anon, authenticated;
revoke all on function public.admin_review_virtual_withdrawal_request(uuid,uuid,boolean) from public, anon, authenticated;
grant execute on function public.create_virtual_withdrawal_request(uuid,numeric,text,text) to service_role;
grant execute on function public.admin_review_virtual_withdrawal_request(uuid,uuid,boolean) to service_role;

-- Disable the previous immediate-settlement routine so stale clients cannot
-- mark a virtual withdrawal as completed immediately.
create or replace function public.create_virtual_withdrawal(
  p_user_id uuid,
  p_amount numeric,
  p_phone_number text,
  p_idempotency_key text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  raise exception 'legacy_immediate_withdrawal_disabled' using errcode='0A000';
end;
$fn$;

revoke all on function public.create_virtual_withdrawal(uuid,numeric,text,text) from public, anon, authenticated, service_role;

commit;
