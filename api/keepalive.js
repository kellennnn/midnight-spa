// Supabase 自動喚醒：Vercel Cron 每天呼叫一次（排程寫在 vercel.json 的 crons），
// 讀一下今天的班表，讓 Supabase 免費方案不會因為「7 天沒有活動」被自動暫停。
// 只做唯讀查詢（get_public_schedule，網站首頁本來就公開在用的函式），不回傳任何資料內容。
export default async function handler(req, res) {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) {
    return res.status(500).json({ ok: false, error: 'Supabase 環境變數沒有設定' });
  }

  const today = new Date().toISOString().slice(0, 10);
  try {
    const response = await fetch(`${url}/rest/v1/rpc/get_public_schedule`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_from: today, p_to: today }),
    });
    return res.status(response.ok ? 200 : 502).json({
      ok: response.ok,
      status: response.status,
      at: new Date().toISOString(),
    });
  } catch (error) {
    return res.status(502).json({ ok: false, error: String(error) });
  }
}
