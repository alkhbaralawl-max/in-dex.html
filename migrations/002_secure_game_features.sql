-- Rukn Al-Gharb: additive security and feature-parity migration.
-- Safe to apply to a preview branch first. No existing rows are deleted or rewritten.

ALTER TABLE public.rg_users
  ADD COLUMN IF NOT EXISTS legacy_user_id text,
  ADD COLUMN IF NOT EXISTS display_name text;

CREATE UNIQUE INDEX IF NOT EXISTS rg_users_legacy_user_id_unique
  ON public.rg_users (legacy_user_id)
  WHERE legacy_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.rg_active_games (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.rg_users(id),
  game_key text NOT NULL,
  idempotency_key uuid NOT NULL,
  bet numeric(18,2) NOT NULL CHECK (bet > 0),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','settled','lost','cashed_out','cancelled')),
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  outcome jsonb,
  payout numeric(18,2) NOT NULL DEFAULT 0 CHECK (payout >= 0),
  balance_after numeric(18,2),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (user_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS rg_active_games_one_active_per_user
  ON public.rg_active_games (user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS rg_active_games_user_created
  ON public.rg_active_games (user_id, started_at DESC);

CREATE TABLE IF NOT EXISTS public.rg_game_rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.rg_users(id),
  game_key text NOT NULL,
  idempotency_key uuid NOT NULL,
  bet numeric(18,2) NOT NULL CHECK (bet > 0),
  outcome jsonb NOT NULL,
  payout numeric(18,2) NOT NULL DEFAULT 0 CHECK (payout >= 0),
  net numeric(18,2) NOT NULL,
  balance_after numeric(18,2) NOT NULL,
  status text NOT NULL CHECK (status IN ('won','lost','cashed_out','void')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS rg_game_rounds_user_created
  ON public.rg_game_rounds (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.rg_chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.rg_users(id),
  sender_role text NOT NULL CHECK (sender_role IN ('player','admin')),
  message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz
);
CREATE INDEX IF NOT EXISTS rg_chat_messages_user_created
  ON public.rg_chat_messages (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.rg_virtual_credit_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.rg_users(id),
  idempotency_key uuid NOT NULL,
  requested_amount numeric(18,2) NOT NULL CHECK (requested_amount > 0),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected')),
  reviewed_by uuid REFERENCES public.rg_admins(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS rg_virtual_credit_requests_status_created
  ON public.rg_virtual_credit_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS rg_virtual_credit_requests_user_created
  ON public.rg_virtual_credit_requests (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.rg_app_config (
  config_key text PRIMARY KEY,
  config_value jsonb NOT NULL,
  updated_by uuid REFERENCES public.rg_admins(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.rg_start_active_game(
  p_user_id uuid,
  p_game_key text,
  p_idempotency_key uuid,
  p_bet numeric,
  p_initial_state jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user public.rg_users%ROWTYPE;
  v_old public.rg_active_games%ROWTYPE;
  v_round_id uuid;
  v_after numeric(18,2);
BEGIN
  IF p_idempotency_key IS NULL OR p_game_key NOT IN ('slot','apple','rocket','crash','wheel','dice') THEN
    RAISE EXCEPTION 'invalid_game_request';
  END IF;

  SELECT * INTO v_old FROM public.rg_active_games
   WHERE user_id=p_user_id AND idempotency_key=p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('roundId',v_old.id,'balance',v_old.balance_after,
      'active',v_old.state,'status',v_old.status,'version',v_old.version,'replayed',true);
  END IF;

  SELECT * INTO v_user FROM public.rg_users WHERE id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found'; END IF;
  IF v_user.status <> 'active' THEN RAISE EXCEPTION 'account_locked'; END IF;
  IF p_bet IS NULL OR p_bet <= 0 OR p_bet <> round(p_bet,2) THEN RAISE EXCEPTION 'invalid_bet'; END IF;
  IF v_user.balance < p_bet THEN RAISE EXCEPTION 'insufficient_balance'; END IF;
  IF EXISTS (SELECT 1 FROM public.rg_active_games WHERE user_id=p_user_id AND status='active') THEN
    RAISE EXCEPTION 'active_game_exists';
  END IF;

  v_after := round(v_user.balance-p_bet,2);
  UPDATE public.rg_users
     SET balance=v_after, wagered=wagered+p_bet, last_play_at=now()
   WHERE id=p_user_id;

  INSERT INTO public.rg_active_games(user_id,game_key,idempotency_key,bet,state,balance_after)
  VALUES(p_user_id,p_game_key,p_idempotency_key,p_bet,coalesce(p_initial_state,'{}'::jsonb),v_after)
  RETURNING id INTO v_round_id;

  INSERT INTO public.rg_wallet_ledger(user_id,event_key,event_type,delta,balance_after,note)
  VALUES(p_user_id,'game-start:'||v_round_id::text,'game-start',-p_bet,v_after,left(p_game_key,100));

  RETURN jsonb_build_object('roundId',v_round_id,'balance',v_after,
    'active',coalesce(p_initial_state,'{}'::jsonb),'status','active','version',1,'replayed',false);
END;
$function$;

CREATE OR REPLACE FUNCTION public.rg_update_active_game(
  p_user_id uuid,
  p_round_id uuid,
  p_expected_version integer,
  p_new_state jsonb,
  p_status text DEFAULT 'active',
  p_payout numeric DEFAULT 0,
  p_outcome jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_game public.rg_active_games%ROWTYPE;
  v_user public.rg_users%ROWTYPE;
  v_after numeric(18,2);
  v_round_status text;
BEGIN
  SELECT * INTO v_game FROM public.rg_active_games
   WHERE id=p_round_id AND user_id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'active_game_not_found'; END IF;

  IF v_game.status <> 'active' THEN
    RETURN jsonb_build_object('roundId',v_game.id,'status',v_game.status,
      'balance',v_game.balance_after,'payout',v_game.payout,'replayed',true);
  END IF;
  IF v_game.version <> p_expected_version THEN RAISE EXCEPTION 'round_version_conflict'; END IF;
  IF p_status NOT IN ('active','settled','lost','cashed_out') THEN RAISE EXCEPTION 'invalid_round_status'; END IF;
  IF p_payout IS NULL OR p_payout < 0 OR p_payout <> round(p_payout,2) THEN RAISE EXCEPTION 'invalid_payout'; END IF;

  IF p_status='active' THEN
    UPDATE public.rg_active_games
       SET state=coalesce(p_new_state,state), version=version+1, updated_at=now()
     WHERE id=p_round_id;
    RETURN jsonb_build_object('roundId',p_round_id,'status','active',
      'balance',v_game.balance_after,'state',coalesce(p_new_state,v_game.state),
      'version',v_game.version+1,'replayed',false);
  END IF;

  IF p_status='lost' AND p_payout <> 0 THEN RAISE EXCEPTION 'invalid_loss_payout'; END IF;

  SELECT * INTO v_user FROM public.rg_users WHERE id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found'; END IF;
  v_after := round(v_user.balance+p_payout,2);
  UPDATE public.rg_users
     SET balance=v_after,
         returned=returned+p_payout,
         rounds=rounds+1,
         wins=wins+CASE WHEN p_payout>v_game.bet THEN 1 ELSE 0 END,
         losses=losses+CASE WHEN p_payout<v_game.bet THEN 1 ELSE 0 END
   WHERE id=p_user_id;

  v_round_status := CASE WHEN p_status='lost' THEN 'lost'
                         WHEN p_status='cashed_out' THEN 'cashed_out'
                         WHEN p_payout>v_game.bet THEN 'won'
                         WHEN p_payout<v_game.bet THEN 'lost'
                         ELSE 'void' END;

  UPDATE public.rg_active_games
     SET status=p_status,state=coalesce(p_new_state,state),outcome=coalesce(p_outcome,'{}'::jsonb),
         payout=p_payout,balance_after=v_after,version=version+1,updated_at=now(),finished_at=now()
   WHERE id=p_round_id;

  INSERT INTO public.rg_game_rounds(user_id,game_key,idempotency_key,bet,outcome,payout,net,balance_after,status)
  VALUES(p_user_id,v_game.game_key,v_game.idempotency_key,v_game.bet,
         coalesce(p_outcome,'{}'::jsonb),p_payout,p_payout-v_game.bet,v_after,v_round_status)
  ON CONFLICT (user_id,idempotency_key) DO NOTHING;

  INSERT INTO public.rg_wallet_ledger(user_id,event_key,event_type,delta,balance_after,note)
  VALUES(p_user_id,'game-settle:'||p_round_id::text,'game-settlement',p_payout,v_after,left(v_game.game_key,100))
  ON CONFLICT (event_key) DO NOTHING;

  RETURN jsonb_build_object('roundId',p_round_id,'status',p_status,'balance',v_after,
    'payout',p_payout,'outcome',coalesce(p_outcome,'{}'::jsonb),'replayed',false);
END;
$function$;

CREATE OR REPLACE FUNCTION public.rg_settle_game_round(
  p_user_id uuid,
  p_game_key text,
  p_idempotency_key uuid,
  p_bet numeric,
  p_outcome jsonb,
  p_payout numeric
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user public.rg_users%ROWTYPE;
  v_old public.rg_game_rounds%ROWTYPE;
  v_after numeric(18,2);
  v_status text;
BEGIN
  IF p_game_key NOT IN ('slot','apple','rocket','crash','wheel','plinko','dice') THEN RAISE EXCEPTION 'invalid_game'; END IF;
  IF p_idempotency_key IS NULL OR p_bet IS NULL OR p_bet<=0 OR p_bet<>round(p_bet,2) THEN
    RAISE EXCEPTION 'invalid_bet';
  END IF;
  IF p_payout IS NULL OR p_payout<0 OR p_payout<>round(p_payout,2) THEN RAISE EXCEPTION 'invalid_payout'; END IF;
  IF p_outcome IS NULL THEN RAISE EXCEPTION 'invalid_outcome'; END IF;

  SELECT * INTO v_old FROM public.rg_game_rounds
   WHERE user_id=p_user_id AND idempotency_key=p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('roundId',v_old.id,'balance',v_old.balance_after,
      'payout',v_old.payout,'outcome',v_old.outcome,'replayed',true);
  END IF;

  SELECT * INTO v_user FROM public.rg_users WHERE id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found'; END IF;
  IF v_user.status <> 'active' THEN RAISE EXCEPTION 'account_locked'; END IF;
  IF EXISTS (SELECT 1 FROM public.rg_active_games WHERE user_id=p_user_id AND status='active') THEN
    RAISE EXCEPTION 'active_game_exists';
  END IF;
  IF v_user.balance<p_bet THEN RAISE EXCEPTION 'insufficient_balance'; END IF;

  v_after:=round(v_user.balance-p_bet+p_payout,2);
  v_status:=CASE WHEN p_payout>p_bet THEN 'won' WHEN p_payout<p_bet THEN 'lost' ELSE 'void' END;

  UPDATE public.rg_users
     SET balance=v_after,wagered=wagered+p_bet,returned=returned+p_payout,
         rounds=rounds+1,
         wins=wins+CASE WHEN p_payout>p_bet THEN 1 ELSE 0 END,
         losses=losses+CASE WHEN p_payout<p_bet THEN 1 ELSE 0 END,
         last_play_at=now()
   WHERE id=p_user_id;

  INSERT INTO public.rg_game_rounds(user_id,game_key,idempotency_key,bet,outcome,payout,net,balance_after,status)
  VALUES(p_user_id,p_game_key,p_idempotency_key,p_bet,p_outcome,p_payout,p_payout-p_bet,v_after,v_status)
  RETURNING * INTO v_old;

  INSERT INTO public.rg_wallet_ledger(user_id,event_key,event_type,delta,balance_after,note)
  VALUES(p_user_id,'game-round:'||p_idempotency_key::text,'game-round',p_payout-p_bet,v_after,left(p_game_key,100));

  RETURN jsonb_build_object('roundId',v_old.id,'balance',v_after,'payout',p_payout,
    'outcome',p_outcome,'replayed',false);
END;
$function$;

CREATE OR REPLACE FUNCTION public.rg_review_virtual_credit_request(
  p_request_id uuid,
  p_admin_id uuid,
  p_approve boolean
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_req public.rg_virtual_credit_requests%ROWTYPE;
  v_user public.rg_users%ROWTYPE;
  v_after numeric(18,2);
  v_status text;
BEGIN
  SELECT * INTO v_req FROM public.rg_virtual_credit_requests WHERE id=p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'credit_request_not_found'; END IF;
  IF v_req.status <> 'pending' THEN
    RETURN jsonb_build_object('duplicate',true,'status',v_req.status);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.rg_admins WHERE id=p_admin_id) THEN
    RAISE EXCEPTION 'admin_required';
  END IF;

  v_status:=CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END;
  IF p_approve THEN
    SELECT * INTO v_user FROM public.rg_users WHERE id=v_req.user_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found'; END IF;
    IF v_user.status<>'active' THEN RAISE EXCEPTION 'account_locked'; END IF;
    v_after:=round(v_user.balance+v_req.requested_amount,2);
    UPDATE public.rg_users SET balance=v_after WHERE id=v_req.user_id;
    INSERT INTO public.rg_wallet_ledger(user_id,event_key,event_type,delta,balance_after,note)
    VALUES(v_req.user_id,'virtual-credit:'||v_req.id::text,'virtual-credit',
           v_req.requested_amount,v_after,'Approved virtual credit request');
  ELSE
    SELECT balance INTO v_after FROM public.rg_users WHERE id=v_req.user_id;
  END IF;

  UPDATE public.rg_virtual_credit_requests
     SET status=v_status,reviewed_by=p_admin_id,reviewed_at=now()
   WHERE id=p_request_id;
  INSERT INTO public.rg_admin_audit(admin_id,action,target_user,details)
  VALUES(p_admin_id,'virtual-credit-'||v_status,v_req.user_id,
         jsonb_build_object('request_id',p_request_id,'amount',v_req.requested_amount));

  RETURN jsonb_build_object('duplicate',false,'status',v_status,'balance',v_after);
END;
$function$;

CREATE OR REPLACE FUNCTION public.rg_virtual_withdrawal(
  p_user_id uuid,
  p_amount numeric,
  p_idempotency_key uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user public.rg_users%ROWTYPE;
  v_after numeric(18,2);
  v_event_key text;
BEGIN
  IF p_idempotency_key IS NULL OR p_amount IS NULL OR p_amount<=0 OR p_amount<>round(p_amount,2) THEN
    RAISE EXCEPTION 'invalid_amount';
  END IF;
  v_event_key:='virtual-withdrawal:'||p_user_id::text||':'||p_idempotency_key::text;
  IF EXISTS (SELECT 1 FROM public.rg_wallet_ledger WHERE event_key=v_event_key) THEN
    SELECT * INTO v_user FROM public.rg_users WHERE id=p_user_id;
    RETURN jsonb_build_object('duplicate',true,'balance',v_user.balance);
  END IF;

  SELECT * INTO v_user FROM public.rg_users WHERE id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found'; END IF;
  IF v_user.status <> 'active' THEN RAISE EXCEPTION 'account_locked'; END IF;
  IF v_user.balance<p_amount THEN RAISE EXCEPTION 'insufficient_balance'; END IF;
  v_after:=round(v_user.balance-p_amount,2);
  UPDATE public.rg_users SET balance=v_after WHERE id=p_user_id;
  INSERT INTO public.rg_wallet_ledger(user_id,event_key,event_type,delta,balance_after,note)
  VALUES(p_user_id,v_event_key,'virtual-withdrawal',-p_amount,v_after,'Virtual demo withdrawal only');
  RETURN jsonb_build_object('duplicate',false,'balance',v_after);
END;
$function$;

CREATE INDEX IF NOT EXISTS rg_admin_audit_created
  ON public.rg_admin_audit (created_at DESC);


-- Admin-managed virtual wallet and game fairness controls.
ALTER TABLE public.rg_users
  ADD COLUMN IF NOT EXISTS scale numeric(5,2) NOT NULL DEFAULT 100 CHECK (scale BETWEEN 5 AND 100),
  ADD COLUMN IF NOT EXISTS registration_bonus numeric(18,2) NOT NULL DEFAULT 0 CHECK (registration_bonus >= 0);


CREATE OR REPLACE FUNCTION public.rg_admin_update_account(
  p_admin_id uuid,
  p_user_id uuid,
  p_legacy_user_id text,
  p_balance numeric,
  p_registration_bonus numeric,
  p_rounds integer,
  p_wins integer,
  p_losses integer,
  p_wagered numeric,
  p_returned numeric,
  p_password_salt text DEFAULT NULL,
  p_password_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user public.rg_users%ROWTYPE;
  v_delta numeric(18,2);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.rg_admins WHERE id=p_admin_id) THEN
    RAISE EXCEPTION 'admin_required';
  END IF;
  IF p_legacy_user_id !~ '^[0-9]{9}$' THEN RAISE EXCEPTION 'invalid_legacy_user_id'; END IF;
  IF p_balance IS NULL OR p_balance<0 OR p_registration_bonus IS NULL OR p_registration_bonus<0 THEN
    RAISE EXCEPTION 'invalid_wallet_values';
  END IF;
  IF p_rounds<0 OR p_wins<0 OR p_losses<0 OR p_wagered<0 OR p_returned<0 THEN
    RAISE EXCEPTION 'invalid_stats';
  END IF;

  SELECT * INTO v_user FROM public.rg_users WHERE id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found'; END IF;
  IF EXISTS (SELECT 1 FROM public.rg_users WHERE legacy_user_id=p_legacy_user_id AND id<>p_user_id) THEN
    RAISE EXCEPTION 'legacy_user_id_taken';
  END IF;

  v_delta:=round(p_balance-v_user.balance,2);
  UPDATE public.rg_users
     SET legacy_user_id=p_legacy_user_id,
         balance=round(p_balance,2),
         registration_bonus=round(p_registration_bonus,2),
         rounds=p_rounds,wins=p_wins,losses=p_losses,
         wagered=round(p_wagered,2),returned=round(p_returned,2),
         password_salt=coalesce(p_password_salt,password_salt),
         password_hash=coalesce(p_password_hash,password_hash)
   WHERE id=p_user_id;

  -- Revoke every existing user session when an administrator changes the password.
  IF p_password_salt IS NOT NULL AND p_password_hash IS NOT NULL THEN
    UPDATE public.rg_sessions SET expires_at=now()
     WHERE kind='user' AND subject_id=p_user_id;
  END IF;

  IF v_delta<>0 THEN
    INSERT INTO public.rg_wallet_ledger(user_id,event_key,event_type,delta,balance_after,note)
    VALUES(p_user_id,'admin-account-edit:'||gen_random_uuid()::text,'admin-account-edit',
           v_delta,round(p_balance,2),'Admin account edit');
  END IF;

  INSERT INTO public.rg_admin_audit(admin_id,action,target_user,details)
  VALUES(p_admin_id,'account-updated',p_user_id,
         jsonb_build_object('legacy_user_id',p_legacy_user_id,'balance_delta',v_delta));

  RETURN jsonb_build_object('userId',p_user_id,'legacyUserId',p_legacy_user_id,'balance',round(p_balance,2));
END;
$function$;


-- Three-visible-reel compatibility function for the existing public UI.
-- The legacy table enforces four stored indices; the fourth is a non-displayed compatibility copy.
CREATE OR REPLACE FUNCTION public.rg_play_slot_3(
  p_user_id uuid,
  p_idempotency_key uuid,
  p_bet numeric,
  p_results integer[]
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user public.rg_users%ROWTYPE;
  v_old public.rg_rounds%ROWTYPE;
  v_cfg jsonb;
  v_symbols jsonb;
  v_distinct integer;
  v_max_count integer;
  v_symbol integer;
  v_mult numeric := 0;
  v_payout numeric(18,2) := 0;
  v_after numeric(18,2);
  v_pattern text := 'no-match';
  v_symbol_ids jsonb;
  v_stored_indices integer[];
BEGIN
  IF p_results IS NULL OR cardinality(p_results)<>3
     OR EXISTS(SELECT 1 FROM unnest(p_results) x WHERE x<0 OR x>5) THEN
    RAISE EXCEPTION 'invalid_results';
  END IF;
  SELECT * INTO v_user FROM public.rg_users WHERE id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found'; END IF;
  SELECT * INTO v_old FROM public.rg_rounds
    WHERE user_id=p_user_id AND idempotency_key=p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('roundId',v_old.id,'symbols',v_old.result_symbols,
      'pattern',v_old.pattern,'multiplier',v_old.multiplier,'payout',v_old.payout,
      'bet',v_old.bet,'balance',v_old.balance_after,'replayed',true);
  END IF;
  IF v_user.status<>'active' THEN RAISE EXCEPTION 'account_locked'; END IF;
  IF p_bet IS NULL OR p_bet<=0 OR p_bet<>round(p_bet,2) THEN RAISE EXCEPTION 'invalid_bet'; END IF;
  SELECT config INTO v_cfg FROM public.rg_game_settings WHERE game_key='wild-west-gold';
  IF v_cfg IS NULL THEN RAISE EXCEPTION 'game_not_configured'; END IF;
  IF p_bet<(v_cfg->>'minBet')::numeric OR p_bet>(v_cfg->>'maxBet')::numeric THEN
    RAISE EXCEPTION 'bet_out_of_range';
  END IF;
  IF v_user.balance<p_bet THEN RAISE EXCEPTION 'insufficient_balance'; END IF;

  v_symbols:=v_cfg->'symbols';
  SELECT count(DISTINCT x),max(n) INTO v_distinct,v_max_count
    FROM (SELECT x,count(*) n FROM unnest(p_results) x GROUP BY x) q;
  IF v_max_count=3 THEN
    v_symbol:=p_results[1];v_pattern:='three-kind';
    v_mult:=coalesce((v_symbols->v_symbol->>'tripleMultiplier')::numeric,0);
  ELSIF v_max_count=2 THEN
    SELECT x INTO v_symbol FROM
      (SELECT x,count(*) n FROM unnest(p_results) x GROUP BY x) q WHERE n=2 LIMIT 1;
    v_pattern:='one-pair';
    v_mult:=coalesce((v_symbols->v_symbol->>'pairMultiplier')::numeric,0);
  END IF;
  IF v_mult<0 OR v_mult>500 THEN RAISE EXCEPTION 'invalid_multiplier_config'; END IF;

  v_payout:=round(p_bet*v_mult,2);
  v_after:=round(v_user.balance-p_bet+v_payout,2);
  v_stored_indices:=ARRAY[p_results[1],p_results[2],p_results[3],p_results[1]];
  SELECT jsonb_agg(v_symbols->i ORDER BY ord) INTO v_symbol_ids
    FROM unnest(v_stored_indices) WITH ORDINALITY AS r(i,ord);

  UPDATE public.rg_users
     SET balance=v_after,rounds=rounds+1,
         wins=wins+CASE WHEN v_payout>p_bet THEN 1 ELSE 0 END,
         losses=losses+CASE WHEN v_payout<p_bet THEN 1 ELSE 0 END,
         wagered=wagered+p_bet,returned=returned+v_payout,last_play_at=now()
   WHERE id=p_user_id;
  INSERT INTO public.rg_rounds(user_id,idempotency_key,bet,result_indices,result_symbols,
    pattern,multiplier,payout,balance_after)
  VALUES(p_user_id,p_idempotency_key,p_bet,v_stored_indices,v_symbol_ids,
    v_pattern,v_mult,v_payout,v_after);
  INSERT INTO public.rg_wallet_ledger(user_id,event_key,event_type,delta,balance_after,note)
  VALUES(p_user_id,'round:'||p_idempotency_key::text,'game-round',v_payout-p_bet,v_after,v_pattern);

  RETURN jsonb_build_object('roundId',(SELECT id FROM public.rg_rounds
    WHERE user_id=p_user_id AND idempotency_key=p_idempotency_key),
    'symbols',v_symbol_ids,'pattern',v_pattern,'multiplier',v_mult,
    'payout',v_payout,'bet',p_bet,'balance',v_after,'replayed',false);
END;
$function$;


CREATE OR REPLACE FUNCTION public.rg_play_slot_3_scaled(
  p_user_id uuid,
  p_idempotency_key uuid,
  p_bet numeric,
  p_results integer[],
  p_multiplier_scale numeric
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user public.rg_users%ROWTYPE;
  v_old public.rg_rounds%ROWTYPE;
  v_cfg jsonb;
  v_symbols jsonb;
  v_max_count integer;
  v_symbol integer;
  v_mult numeric := 0;
  v_payout numeric(18,2) := 0;
  v_after numeric(18,2);
  v_pattern text := 'no-match';
  v_symbol_ids jsonb;
  v_stored_indices integer[];
BEGIN
  IF p_results IS NULL OR cardinality(p_results)<>3
     OR EXISTS(SELECT 1 FROM unnest(p_results) x WHERE x<0 OR x>5) THEN
    RAISE EXCEPTION 'invalid_results';
  END IF;
  IF p_multiplier_scale IS NULL OR p_multiplier_scale<0 OR p_multiplier_scale>100 THEN
    RAISE EXCEPTION 'invalid_multiplier_scale';
  END IF;

  SELECT * INTO v_user FROM public.rg_users WHERE id=p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'user_not_found'; END IF;
  SELECT * INTO v_old FROM public.rg_rounds
    WHERE user_id=p_user_id AND idempotency_key=p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('roundId',v_old.id,'symbols',v_old.result_symbols,
      'pattern',v_old.pattern,'multiplier',v_old.multiplier,'payout',v_old.payout,
      'bet',v_old.bet,'balance',v_old.balance_after,'replayed',true);
  END IF;
  IF v_user.status<>'active' THEN RAISE EXCEPTION 'account_locked'; END IF;
  IF p_bet IS NULL OR p_bet<=0 OR p_bet<>round(p_bet,2) THEN RAISE EXCEPTION 'invalid_bet'; END IF;

  SELECT config INTO v_cfg FROM public.rg_game_settings WHERE game_key='wild-west-gold';
  IF v_cfg IS NULL THEN RAISE EXCEPTION 'game_not_configured'; END IF;
  IF p_bet<(v_cfg->>'minBet')::numeric OR p_bet>(v_cfg->>'maxBet')::numeric THEN
    RAISE EXCEPTION 'bet_out_of_range';
  END IF;
  IF v_user.balance<p_bet THEN RAISE EXCEPTION 'insufficient_balance'; END IF;

  v_symbols:=v_cfg->'symbols';
  SELECT max(n) INTO v_max_count
    FROM (SELECT x,count(*) n FROM unnest(p_results) x GROUP BY x) q;
  IF v_max_count=3 THEN
    v_symbol:=p_results[1];v_pattern:='three-kind';
    v_mult:=coalesce((v_symbols->v_symbol->>'tripleMultiplier')::numeric,0);
  ELSIF v_max_count=2 THEN
    SELECT x INTO v_symbol FROM
      (SELECT x,count(*) n FROM unnest(p_results) x GROUP BY x) q WHERE n=2 LIMIT 1;
    v_pattern:='one-pair';
    v_mult:=coalesce((v_symbols->v_symbol->>'pairMultiplier')::numeric,0);
  END IF;
  v_mult:=least(v_mult*p_multiplier_scale,20);
  IF v_mult<0 THEN RAISE EXCEPTION 'invalid_multiplier_config'; END IF;

  v_payout:=round(p_bet*v_mult,2);
  v_after:=round(v_user.balance-p_bet+v_payout,2);
  v_stored_indices:=ARRAY[p_results[1],p_results[2],p_results[3],p_results[1]];
  SELECT jsonb_agg(v_symbols->i ORDER BY ord) INTO v_symbol_ids
    FROM unnest(v_stored_indices) WITH ORDINALITY AS r(i,ord);

  UPDATE public.rg_users
     SET balance=v_after,rounds=rounds+1,
         wins=wins+CASE WHEN v_payout>p_bet THEN 1 ELSE 0 END,
         losses=losses+CASE WHEN v_payout<p_bet THEN 1 ELSE 0 END,
         wagered=wagered+p_bet,returned=returned+v_payout,last_play_at=now()
   WHERE id=p_user_id;
  INSERT INTO public.rg_rounds(user_id,idempotency_key,bet,result_indices,result_symbols,
    pattern,multiplier,payout,balance_after)
  VALUES(p_user_id,p_idempotency_key,p_bet,v_stored_indices,v_symbol_ids,
    v_pattern,v_mult,v_payout,v_after);
  INSERT INTO public.rg_wallet_ledger(user_id,event_key,event_type,delta,balance_after,note)
  VALUES(p_user_id,'round:'||p_idempotency_key::text,'game-round',v_payout-p_bet,v_after,v_pattern);

  RETURN jsonb_build_object('roundId',(SELECT id FROM public.rg_rounds
    WHERE user_id=p_user_id AND idempotency_key=p_idempotency_key),
    'symbols',v_symbol_ids,'pattern',v_pattern,'multiplier',v_mult,
    'payout',v_payout,'bet',p_bet,'balance',v_after,'replayed',false);
END;
$function$;


-- SECURITY DEFINER routines are callable only by the trusted server-side database role.
REVOKE ALL ON FUNCTION public.rg_start_active_game(uuid,text,uuid,numeric,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rg_update_active_game(uuid,uuid,integer,jsonb,text,numeric,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rg_settle_game_round(uuid,text,uuid,numeric,jsonb,numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rg_review_virtual_credit_request(uuid,uuid,boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rg_virtual_withdrawal(uuid,numeric,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rg_admin_update_account(uuid,uuid,text,numeric,numeric,integer,integer,integer,numeric,numeric,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rg_play_slot_3(uuid,uuid,numeric,integer[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rg_play_slot_3_scaled(uuid,uuid,numeric,integer[],numeric) FROM PUBLIC;


-- Keep the slot engine's database-side bounds aligned with the global admin settings.
DO $settings$
DECLARE
  v_settings jsonb;
  v_min numeric;
  v_max numeric;
BEGIN
  SELECT config_value INTO v_settings FROM public.rg_app_config WHERE config_key='settings' LIMIT 1;
  v_min:=coalesce(nullif(v_settings->>'minBet','')::numeric,1);
  v_max:=coalesce(nullif(v_settings->>'maxBet','')::numeric,0);
  IF v_max<=0 THEN v_max:=1000000000; END IF;
  UPDATE public.rg_game_settings
     SET config=jsonb_set(jsonb_set(config,'{minBet}',to_jsonb(v_min)),'{maxBet}',to_jsonb(v_max))
   WHERE game_key='wild-west-gold';
END;
$settings$;
