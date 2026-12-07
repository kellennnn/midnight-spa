-- 會員預約要由店家開通：客人開卡後先只是一般客資，會員頁只有會員卡跟 QR Code；
-- 專案所有者（owner）在後台「會員資料」幫這位會員開通預約後，會員頁才會出現「預約」，
-- 客人才能自己線上預約。
--
-- 這份 SQL 做三件事：
--   1. members 多一欄 can_book（是否已開通預約），預設 false：
--      現有會員全部先關閉，之後新開卡的會員也一樣預設關閉，由 owner 一個一個開通。
--   2. 新增 admin_set_member_booking()：開通 / 關閉某位會員的預約，只有 owner 能用
--      （不開放給任何員工權限）。
--   3. 送出預約的函式多一道檢查：沒開通的會員，就算繞過網站畫面直接打 API 也約不進來。
--      其他規則（頻率限制、班表、撞單檢查）跟 016 版本完全一樣。
--
-- 已經送出的預約不受影響：會員被關閉後，舊的預約一樣留在後台「預約管理」照常處理。
--
-- 執行方式：Supabase 後台 -> SQL Editor -> 貼上整段 -> Run

-- 1) 是否已開通預約
alter table members
  add column if not exists can_book boolean not null default false;

-- 2) owner 開通 / 關閉會員預約
create or replace function admin_set_member_booking(p_id uuid, p_can_book boolean)
returns setof members
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_owner_user() then
    raise exception '只有專案所有者可以開通或關閉會員預約';
  end if;

  return query
    update members
    set can_book = coalesce(p_can_book, false)
    where id = p_id
    returning *;
end;
$$;

grant execute on function admin_set_member_booking(uuid, boolean) to authenticated;

-- 3) 送出預約：多檢查會員是否已開通預約
create or replace function submit_booking_request(
  p_line_user_id text,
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
declare
  v_member_id uuid;
  v_can_book boolean;
  v_pending_count int;
  v_recent_count int;
  v_start timestamp;
begin
  select id, can_book into v_member_id, v_can_book from members where line_user_id = p_line_user_id limit 1;
  if v_member_id is null then
    raise exception '找不到會員資料，請先完成會員註冊';
  end if;

  -- 018 新增：店家還沒幫這位會員開通預約，就不能送出預約
  if not coalesce(v_can_book, false) then
    raise exception '尚未開通線上預約功能';
  end if;

  select count(*) into v_pending_count
    from bookings where member_id = v_member_id and status = 'pending';
  if v_pending_count >= 5 then
    raise exception '您目前已有太多筆待確認的預約，請等店家處理後再送出新的預約';
  end if;

  select count(*) into v_recent_count
    from bookings where member_id = v_member_id and created_at > now() - interval '1 hour';
  if v_recent_count >= 5 then
    raise exception '短時間內送出太多預約請求，請稍後再試';
  end if;

  if p_preferred_time is null or p_preferred_time !~ '^\d{2}:\d{2}$' then
    raise exception '請選擇預約時段';
  end if;

  v_start := p_preferred_date + p_preferred_time::time;

  if v_start < (now() at time zone 'Asia/Taipei') then
    raise exception '這個時段已經過了，請選擇其他時段';
  end if;

  if v_start > (now() at time zone 'Asia/Taipei') + interval '31 days' then
    raise exception '目前只開放預約 30 天內的時段';
  end if;

  if p_therapist_id is not null and p_therapist_id <> '' then
    if not therapist_is_free(p_therapist_id, v_start) then
      raise exception '%', coalesce(nullif(p_therapist_preference, ''), '這位人員') || ' 這個時段沒有排班或已經被預約，請選擇其他時段';
    end if;
  else
    if not exists (
      select 1 from therapist_shifts s
      where s.shift_date between (v_start::date - 1) and v_start::date
        and therapist_is_free(s.therapist_id, v_start)
    ) then
      raise exception '這個時段沒有可以安排的人員，請選擇其他時段';
    end if;
  end if;

  return query
    insert into bookings (member_id, preferred_date, preferred_time, service_item, therapist_preference, therapist_id, note)
    values (
      v_member_id, p_preferred_date, p_preferred_time, p_service_item,
      case when nullif(p_therapist_id, '') is null then null else nullif(p_therapist_preference, '') end,
      nullif(p_therapist_id, ''),
      p_note
    )
    returning *;
end;
$$;

grant execute on function submit_booking_request(text, date, text, text, text, text, text) to anon;
