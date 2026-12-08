-- 資安修補（2026-12 稽核）：會員身分改成由伺服器驗證 LINE ID token，不再相信前端傳來的 line_user_id。
--
-- 問題：001 / 011 / 015 / 018 的會員函式都只拿 p_line_user_id 這個字串當身分。
-- LINE userId 不是密碼，只要有人知道某位會員的 userId（客服紀錄、截圖、其他 LINE 工具都可能看到），
-- 就能不經過 LINE 登入，直接用網站公開的 anon key 讀出那位會員的真名、電話、生日，
-- 取消他的預約、改掉他的暱稱，或搶先用他的 userId 開卡讓本人開不了卡。
--
-- 修法：前端改送 liff.getIDToken() 拿到的 ID token，這份 SQL 新增的會員函式在資料庫裡：
--   1. 先在本地解開 token 看 aud（必須是你的 LINE Login channel id）跟 exp（沒過期），
--      格式不對或明顯無效的直接拒絕，不會打到 LINE；
--   2. 再呼叫 LINE 官方的驗證 API（https://api.line.me/oauth2/v2.1/verify）確認簽章，
--      從回應的 sub 拿到真正的 LINE userId；
--   3. 驗證過的 token 存 hash 快取到它過期為止，同一個 token 不會每次都打 LINE。
-- 之後所有會員動作都用驗證出來的 userId，客人自己沒辦法指定要當誰。
--
-- 新函式（前端 src/routes/member.tsx 改用這些）：
--   member_get_card、member_register、member_update_nickname、
--   member_get_bookings、member_cancel_booking、member_submit_booking
-- 舊函式（帶 p_line_user_id 的那幾支）這份先保留，讓還沒更新的前端不會壞；
-- 新前端部署完成後再跑 021 收回舊函式的權限，才算完全關閉。
--
-- 執行前要做的設定（兩件，都在 LINE Developers 後台看得到）：
--   A. LIFF app 的 Scopes 要勾 openid（沒勾的話前端拿不到 ID token）。
--   B. 下面第 2 段的 channel id 要換成你的 LINE Login channel id：
--      就是 VITE_LIFF_ID 裡「-」前面那一串數字（例如 LIFF ID 是 1234567890-AbCdEfGh，就填 1234567890）。
--
-- 這份會啟用 Supabase 內建的 http 擴充（同步呼叫外部 API 用，跟通知用的 pg_net 不同）。
--
-- 執行方式：Supabase 後台 -> SQL Editor -> 把第 2 段的 channel id 換掉 -> 貼上整段 -> Run

-- 1) 同步 HTTP 擴充（Supabase 內建，只是預設沒開）
create extension if not exists http with schema extensions;
create extension if not exists pgcrypto with schema extensions;  -- token hash 用（Supabase 預設已開）

-- 2) LINE Login channel id（不是秘密，只是驗證 token 時比對用）
create table if not exists line_login_settings (
  id int primary key default 1 check (id = 1),
  channel_id text not null
);
alter table line_login_settings enable row level security;
-- 不開任何 policy：只有下面的 security definer 函式讀得到

insert into line_login_settings (id, channel_id)
values (1, '請換成你的LINE_LOGIN_CHANNEL_ID')
on conflict (id) do update set channel_id = excluded.channel_id;

-- 3) 驗證過的 token 快取（只存 sha256 hash，不存 token 本身）
create table if not exists line_id_token_cache (
  token_hash text primary key,
  line_user_id text not null,
  expires_at timestamptz not null
);
alter table line_id_token_cache enable row level security;
-- 不開任何 policy

-- 4) 驗證 ID token，回傳真正的 LINE userId；任何不對都直接丟錯
create or replace function verify_line_id_token(p_id_token text)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_channel_id text;
  v_hash text;
  v_cached text;
  v_parts text[];
  v_payload_b64 text;
  v_payload jsonb;
  v_exp bigint;
  v_resp extensions.http_response;
  v_body jsonb;
  v_sub text;
begin
  select channel_id into v_channel_id from line_login_settings where id = 1;
  if v_channel_id is null or v_channel_id !~ '^\d+$' then
    raise exception '會員登入尚未設定完成（LINE Login channel id），請聯絡店家';
  end if;

  if p_id_token is null or length(p_id_token) > 4096 then
    raise exception 'LINE 登入資訊無效，請重新開啟頁面';
  end if;

  v_hash := encode(extensions.digest(p_id_token, 'sha256'), 'hex');

  select line_user_id into v_cached
    from line_id_token_cache
    where token_hash = v_hash and expires_at > now();
  if v_cached is not null then
    return v_cached;
  end if;

  -- 本地先擋掉格式不對 / 別的 channel / 已過期的 token，不浪費一次 LINE API 呼叫
  v_parts := string_to_array(p_id_token, '.');
  if array_length(v_parts, 1) <> 3 then
    raise exception 'LINE 登入資訊無效，請重新開啟頁面';
  end if;

  begin
    v_payload_b64 := translate(v_parts[2], '-_', '+/');
    v_payload_b64 := v_payload_b64 || repeat('=', (4 - length(v_payload_b64) % 4) % 4);
    v_payload := convert_from(decode(v_payload_b64, 'base64'), 'UTF8')::jsonb;
    v_exp := (v_payload ->> 'exp')::bigint;
  exception when others then
    raise exception 'LINE 登入資訊無效，請重新開啟頁面';
  end;

  if coalesce(v_payload ->> 'aud', '') <> v_channel_id then
    raise exception 'LINE 登入資訊無效，請重新開啟頁面';
  end if;
  if v_exp is null or to_timestamp(v_exp) <= now() then
    raise exception 'LINE 登入已過期，請重新開啟頁面';
  end if;

  -- 交給 LINE 驗證簽章、發行者、對象、有效期限
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '5000');
  select * into v_resp from extensions.http_post(
    'https://api.line.me/oauth2/v2.1/verify',
    'id_token=' || extensions.urlencode(p_id_token) || '&client_id=' || extensions.urlencode(v_channel_id),
    'application/x-www-form-urlencoded'
  );

  if v_resp.status <> 200 then
    raise exception 'LINE 登入已過期或無效，請重新開啟頁面';
  end if;

  v_body := v_resp.content::jsonb;
  v_sub := v_body ->> 'sub';
  if coalesce(v_sub, '') = ''
     or coalesce(v_body ->> 'aud', '') <> v_channel_id
     or coalesce(v_body ->> 'iss', '') <> 'https://access.line.me' then
    raise exception 'LINE 登入資訊無效，請重新開啟頁面';
  end if;

  -- 順手清掉過期的快取，表不會一直長大
  delete from line_id_token_cache where expires_at <= now();
  insert into line_id_token_cache (token_hash, line_user_id, expires_at)
    values (v_hash, v_sub, to_timestamp((v_body ->> 'exp')::bigint))
    on conflict (token_hash) do update
      set line_user_id = excluded.line_user_id, expires_at = excluded.expires_at;

  return v_sub;
end;
$$;

-- verify_line_id_token 只給下面的函式內部用，不開放直接呼叫
revoke execute on function verify_line_id_token(text) from public, anon, authenticated;

-- 5) 新的會員函式：身分一律來自驗證過的 token，內部再沿用原本的規則（019 / 011 / 018）

create or replace function member_get_card(p_id_token text)
returns setof member_card
language plpgsql
security definer
set search_path = public
as $$
begin
  return query select * from get_member_by_line_id(verify_line_id_token(p_id_token));
end;
$$;

create or replace function member_register(
  p_id_token text,
  p_display_name text,
  p_real_name text,
  p_phone text,
  p_birth_month int,
  p_birth_day int,
  p_birth_year int
) returns setof member_card
language plpgsql
security definer
set search_path = public
as $$
begin
  return query select * from register_member(
    verify_line_id_token(p_id_token), p_display_name, p_real_name, p_phone,
    p_birth_month, p_birth_day, p_birth_year
  );
end;
$$;

create or replace function member_update_nickname(p_id_token text, p_new_name text)
returns setof member_card
language plpgsql
security definer
set search_path = public
as $$
declare
  v_line_user_id text := verify_line_id_token(p_id_token);
  v_id uuid;
begin
  if p_new_name is null or length(trim(p_new_name)) = 0 or length(p_new_name) > 20 then
    raise exception '暱稱請輸入 1 到 20 個字';
  end if;

  select id into v_id from members where line_user_id = v_line_user_id limit 1;
  return query select * from update_member_nickname(v_id, v_line_user_id, trim(p_new_name));
end;
$$;

create or replace function member_get_bookings(p_id_token text)
returns setof bookings
language plpgsql
security definer
set search_path = public
as $$
begin
  return query select * from get_my_bookings(verify_line_id_token(p_id_token));
end;
$$;

create or replace function member_cancel_booking(p_id_token text, p_id uuid)
returns setof bookings
language plpgsql
security definer
set search_path = public
as $$
begin
  return query select * from cancel_my_booking(p_id, verify_line_id_token(p_id_token));
end;
$$;

create or replace function member_submit_booking(
  p_id_token text,
  p_preferred_date date,
  p_preferred_time text,
  p_service_item text,
  p_therapist_preference text,
  p_note text,
  p_therapist_id text
) returns setof bookings
language plpgsql
security definer
set search_path = public
as $$
begin
  return query select * from submit_booking_request(
    verify_line_id_token(p_id_token), p_preferred_date, p_preferred_time,
    p_service_item, p_therapist_preference, p_note, p_therapist_id
  );
end;
$$;

grant execute on function member_get_card(text) to anon;
grant execute on function member_register(text, text, text, text, int, int, int) to anon;
grant execute on function member_update_nickname(text, text) to anon;
grant execute on function member_get_bookings(text) to anon;
grant execute on function member_cancel_booking(text, uuid) to anon;
grant execute on function member_submit_booking(text, date, text, text, text, text, text) to anon;
