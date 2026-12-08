-- 資安修補（2026-12 稽核）最後一步：收回「直接帶 line_user_id」的舊會員函式，只留 020 的 token 版本。
--
-- ⚠️ 一定要等這兩件事都完成才跑，不然會員頁會壞掉：
--   1. 020 已經跑過，而且 line_login_settings 的 channel id 已經填好；
--   2. 改用 member_* 新函式的前端已經部署上線（Vercel 正式環境），
--      而且你用手機從 LINE 打開會員頁，確認看得到會員卡。
--
-- 跑完之後，舊函式只剩資料庫內部（020 的新函式）能呼叫，
-- 外面拿 anon key 直接打 get_member_by_line_id('某人的 userId') 這類請求會被拒絕。
-- 不用 drop：020 的新函式內部還在用它們。
--
-- 執行方式：Supabase 後台 -> SQL Editor -> 貼上整段 -> Run

revoke execute on function get_member_by_line_id(text) from public, anon, authenticated;
revoke execute on function update_member_nickname(uuid, text, text) from public, anon, authenticated;
revoke execute on function register_member(text, text, text, text, int, int, int) from public, anon, authenticated;
revoke execute on function get_my_bookings(text) from public, anon, authenticated;
revoke execute on function cancel_my_booking(uuid, text) from public, anon, authenticated;
revoke execute on function submit_booking_request(text, date, text, text, text, text, text) from public, anon, authenticated;
-- 016 留下的 6 參數舊版只會丟錯，一併收回
revoke execute on function submit_booking_request(text, date, text, text, text, text) from public, anon, authenticated;
