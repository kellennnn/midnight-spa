-- 資安修補（2026-12 稽核）：這份修兩個問題，跑完馬上生效，現在的網站照常能用，不用等前端更新。
--
-- 1. members 表還開著「任何人都能直接 insert」的後門
--    015 原本要收回 anon 直接寫 members 表的權限，但它 drop 的是 001 的舊政策名稱
--    "anon can register as new member"；004 早就把那條改名成
--    "anyone can register as new member"（to public with check (true)），所以這條一直沒被刪掉。
--    結果任何人拿網站上公開的 anon key，就能不經過 register_member 直接新增會員，
--    而且欄位隨便填：自己把 can_book 設成 true（繞過 owner 開通預約）、
--    假造 vip_level / staff_notes / member_code，或塞 created_at 在未來的資料，
--    讓 register_member 的「10 分鐘內開卡數」永遠超過 30，全站新客人都開不了卡。
--    修法：真的把那條政策刪掉、收回 anon / authenticated 對 members 的 insert 權限，
--    開卡只剩 register_member 一條路；計數也加上 created_at <= now() 的上限。
--
-- 2. 會員頁的函式把店內專用欄位一起回傳給客人
--    get_member_by_line_id / update_member_nickname / register_member 都是 returns setof members
--    + select * / returning *，後來加的 staff_notes（師傅專用備註）、is_blacklisted、
--    blacklist_reason、no_show_count、cancellation_count 也一起傳到客人的瀏覽器。
--    修法：新增 member_card 型別，只列會員頁實際用到的欄位（對應 src/routes/member.tsx
--    的 MemberProfile），三支函式改成回傳這個型別。
--
-- 函式名稱和參數都沒變，前端不用改；回傳型別換了，所以要先 drop 再重建，重建後重新 grant 給 anon。
-- 020 會再加上 LINE ID token 驗證，這份不處理身分驗證。
--
-- 執行方式：Supabase 後台 -> SQL Editor -> 貼上整段 -> Run

-- 1) 收回直接 insert members 的後門
drop policy if exists "anyone can register as new member" on members;
drop policy if exists "anon can register as new member" on members;
revoke insert on table members from anon, authenticated;

-- 2) 會員頁看得到的欄位（不含任何店內專用欄位）
do $$
begin
  if not exists (select 1 from pg_type where typname = 'member_card') then
    create type member_card as (
      id uuid,
      line_user_id text,
      member_code text,
      display_name text,
      real_name text,
      phone text,
      birth_month int,
      birth_day int,
      birth_year int,
      vip_level text,
      nickname_locked boolean,
      pressure_preference text,
      focus_areas text[],
      avoid_areas text[],
      aroma_preference text[],
      interaction_style text,
      can_book boolean
    );
  end if;
end $$;

create or replace function to_member_card(m members)
returns member_card
language sql
immutable
set search_path = public
as $$
  select row(
    m.id, m.line_user_id, m.member_code, m.display_name, m.real_name, m.phone,
    m.birth_month, m.birth_day, m.birth_year, m.vip_level, m.nickname_locked,
    m.pressure_preference, m.focus_areas, m.avoid_areas, m.aroma_preference,
    m.interaction_style, m.can_book
  )::member_card;
$$;

-- 3) 三支會員函式改成只回傳 member_card
drop function if exists get_member_by_line_id(text);
create function get_member_by_line_id(p_line_user_id text)
returns setof member_card
language sql
security definer
set search_path = public
stable
as $$
  select (to_member_card(m)).* from members m where m.line_user_id = p_line_user_id limit 1;
$$;

drop function if exists update_member_nickname(uuid, text, text);
create function update_member_nickname(p_id uuid, p_line_user_id text, p_new_name text)
returns setof member_card
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
    with updated as (
      update members
      set display_name = p_new_name, nickname_locked = true
      where id = p_id
        and line_user_id = p_line_user_id
        and nickname_locked = false
      returning *
    )
    select (to_member_card(u)).* from updated u;
end;
$$;

drop function if exists register_member(text, text, text, text, int, int, int);
create function register_member(
  p_line_user_id text,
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
declare
  v_recent_count int;
  v_code text;
  v_attempt int;
  v_result members;
begin
  if coalesce(trim(p_line_user_id), '') = '' then
    raise exception '無法取得 LINE 帳號資訊，請重新開啟頁面';
  end if;

  if exists (select 1 from members where line_user_id = p_line_user_id) then
    raise exception '此 LINE 帳號已經開過會員卡了';
  end if;

  -- 019：加上 created_at <= now()，未來時間的資料不會被算進來
  select count(*) into v_recent_count
    from members
    where created_at > now() - interval '10 minutes'
      and created_at <= now();

  if v_recent_count >= 30 then
    raise exception '目前開卡人數較多，請稍後再試一次';
  end if;

  for v_attempt in 1..5 loop
    v_code := 'LSP-' || lpad(floor(random() * 900000 + 100000)::text, 6, '0');

    begin
      insert into members (
        line_user_id, member_code, display_name, real_name, phone,
        birth_month, birth_day, birth_year, vip_level
      ) values (
        p_line_user_id, v_code, p_display_name, p_real_name, p_phone,
        p_birth_month, p_birth_day, p_birth_year, 'VIP'
      ) returning * into v_result;

      return next to_member_card(v_result);
      return;
    exception when unique_violation then
      if v_attempt = 5 then
        raise exception '開卡失敗，請重新整理頁面再試一次';
      end if;
    end;
  end loop;
end;
$$;

grant execute on function get_member_by_line_id(text) to anon;
grant execute on function update_member_nickname(uuid, text, text) to anon;
grant execute on function register_member(text, text, text, text, int, int, int) to anon;

-- 4) 檢查有沒有已經被植入的資料（只是查詢，不會改任何東西；有結果的話請人工確認後再處理）
--    a. created_at 在未來的會員（正常開卡不可能出現）：
--       select id, line_user_id, member_code, created_at from members where created_at > now() + interval '1 minute';
--    b. 已開通預約、但不是你在後台開通的會員（對照你的記憶 / 後台紀錄）：
--       select id, line_user_id, member_code, real_name, created_at from members where can_book order by created_at desc;
