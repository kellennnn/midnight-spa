import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import liff from '@line/liff';
import { QRCodeSVG } from 'qrcode.react';
import { supabase } from '../lib/supabase';
import content from '@/content.json';
import { BrandMark } from '@/lib/BrandMark';
import {
  addDays,
  availableSlots,
  shiftLabel,
  shortTime,
  taipeiNow,
  type BusySlot,
  type ShiftRow,
} from '@/lib/schedule';
import { useTherapists } from '@/lib/therapists';
import { Sparkles, Crown, Phone, Calendar, User, Pencil, CalendarPlus, X, Clock3 } from 'lucide-react';

export const Route = createFileRoute('/member')({
  component: MemberComponent,
});

// 取得目前 LINE 登入的 ID token，交給伺服器驗證身分（見 supabase/sql/020_member_line_token_auth.sql）。
// 伺服器不再相信前端傳來的 LINE userId，所有會員函式都只收這個 token。
// token 快過期就重新走一次 LINE 登入；回傳 null 代表正在跳轉，呼叫端直接結束就好。
function getIdToken(): string | null {
  const token = liff.getIDToken();
  const decoded = liff.getDecodedIDToken();
  if (!token || !decoded) {
    throw new Error('無法取得 LINE 登入資訊（LIFF 需要開啟 openid 權限）');
  }
  if (!decoded.exp || decoded.exp * 1000 < Date.now() + 60_000) {
    liff.logout();
    liff.login({ redirectUri: window.location.href });
    return null;
  }
  return token;
}

interface MemberProfile {
  id: string;
  line_user_id: string;
  member_code: string;
  display_name: string;
  real_name: string;
  phone: string;
  birth_month: number | null;
  birth_day: number | null;
  birth_year: number | null;
  vip_level: string;
  nickname_locked: boolean;
  pressure_preference: string | null;
  focus_areas: string[];
  avoid_areas: string[];
  aroma_preference: string[];
  interaction_style: string | null;
  // 店家（owner）在後台開通後才是 true；沒開通的會員只是客資，會員頁只顯示會員卡
  can_book: boolean;
}

interface Booking {
  id: string;
  preferred_date: string;
  preferred_time: string | null;
  service_item: string;
  therapist_preference: string | null;
  note: string | null;
  status: 'pending' | 'confirmed' | 'declined' | 'cancelled' | 'completed';
  staff_note: string | null;
  created_at: string;
}

// 預約只開放 30 天內（伺服器端也有同樣的限制）
const BOOKING_WINDOW_DAYS = 30;

const BOOKING_STATUS_LABEL: Record<Booking['status'], { label: string; className: string }> = {
  pending: { label: '待確認', className: 'text-yellow-400 border-yellow-500/30 bg-yellow-500/10' },
  confirmed: { label: '已確認', className: 'text-green-400 border-green-500/30 bg-green-500/10' },
  declined: { label: '無法安排', className: 'text-red-400 border-red-500/30 bg-red-500/10' },
  cancelled: { label: '已取消', className: 'text-neutral-500 border-neutral-700 bg-neutral-800/40' },
  completed: { label: '已完成', className: 'text-[#d4af37] border-[#d4af37]/30 bg-[#d4af37]/10' },
};

function MemberComponent() {
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<MemberProfile | null>(null);
  const [lineProfile, setLineProfile] = useState<{ userId: string; displayName: string; pictureUrl?: string } | null>(null);
  // LINE 登入失敗時顯示的錯誤（不再 fallback 成共用的測試帳號）
  const [authError, setAuthError] = useState('');

  const [realName, setRealName] = useState('');
  const [regNickname, setRegNickname] = useState('');
  const [phone, setPhone] = useState('');
  const [birthMonth, setBirthMonth] = useState('');
  const [birthDay, setBirthDay] = useState('');
  const [birthYear, setBirthYear] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [editingNickname, setEditingNickname] = useState(false);
  const [nicknameInput, setNicknameInput] = useState('');
  const [nicknameSubmitting, setNicknameSubmitting] = useState(false);

  const [activeTab, setActiveTab] = useState<'card' | 'booking'>('card');
  // 沒開通預約的會員：不顯示分頁，只看得到會員卡（QR Code）
  const canBook = !!profile?.can_book;
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [showBookingForm, setShowBookingForm] = useState(false);
  const [bookingSubmitting, setBookingSubmitting] = useState(false);
  const [bookingForm, setBookingForm] = useState({
    date: '',
    time: '',
    service: content.services?.[0]?.name || '',
    therapist: '', // 人員的固定代號（therapists 表的 id），空字串 = 不指定
    note: '',
  });
  // 人員清單（後台「人員管理」編輯，只有上架中的人員）
  const { therapists: activeTherapists } = useTherapists('public');
  // 選定日期那天的班表 + 已被確認預約佔掉的時段，用來決定可以選哪些人員 / 時段
  const [daySchedule, setDaySchedule] = useState<{ date: string; shifts: ShiftRow[]; busy: BusySlot[] } | null>(null);
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [scheduleError, setScheduleError] = useState('');

  useEffect(() => {
    const date = bookingForm.date;
    if (!date) {
      setDaySchedule(null);
      return;
    }
    let cancelled = false;
    setScheduleLoading(true);
    setScheduleError('');
    // 前一天的跨夜班會延續到這一天凌晨，所以從前一天開始查
    Promise.all([
      supabase.rpc('get_public_schedule', { p_from: addDays(date, -1), p_to: date }),
      supabase.rpc('get_busy_slots', { p_from: addDays(date, -1), p_to: date }),
    ]).then(([shiftRes, busyRes]) => {
      if (cancelled) return;
      if (shiftRes.error || busyRes.error) {
        console.error(shiftRes.error || busyRes.error);
        setScheduleError('目前無法讀取班表，請稍後再試');
        setDaySchedule(null);
      } else {
        setDaySchedule({ date, shifts: shiftRes.data ?? [], busy: busyRes.data ?? [] });
      }
      setScheduleLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [bookingForm.date]);

  // 這一天有空的人員（附上班時間），跟目前條件下可以選的時段
  const bookingOptions = useMemo(() => {
    if (!daySchedule || daySchedule.date !== bookingForm.date) return null;
    const { date, shifts, busy } = daySchedule;
    const therapists = activeTherapists
      .filter((t) => availableSlots(date, t.id, shifts, busy).length > 0)
      .map((t) => {
        const own = shifts.find((s) => s.therapist_id === t.id && s.shift_date === date);
        const carried = shifts.find((s) => s.therapist_id === t.id && s.shift_date !== date);
        return { ...t, hours: own ? shiftLabel(own) : carried ? `~ ${shortTime(carried.end_time)}` : '' };
      });
    const therapistId = therapists.some((t) => t.id === bookingForm.therapist) ? bookingForm.therapist : null;
    return { therapists, times: availableSlots(date, therapistId, shifts, busy) };
  }, [daySchedule, bookingForm.date, bookingForm.therapist, activeTherapists]);

  // 換了日期 / 人員之後，原本選的人員或時段不能約了就清掉，避免送出不存在的組合
  useEffect(() => {
    if (!bookingOptions) return;
    setBookingForm((f) => {
      const therapistOk = !f.therapist || bookingOptions.therapists.some((t) => t.id === f.therapist);
      const next = therapistOk ? f : { ...f, therapist: '' };
      return next.time && !bookingOptions.times.includes(next.time) ? { ...next, time: '' } : next;
    });
  }, [bookingOptions]);

  useEffect(() => {
    const initLiff = async () => {
      try {
        const liffId = import.meta.env.VITE_LIFF_ID;
        if (!liffId) {
          throw new Error('VITE_LIFF_ID 沒有設定');
        }

        await liff.init({ liffId });

        if (!liff.isLoggedIn()) {
          // 不是每次開這個網址都一定會自動帶著 LINE 登入狀態（例如直接貼網址
          // 在瀏覽器打開、或不是從官方帳號選單點進來），這時候要主動導去 LINE
          // 登入頁，確認是「這支手機、這個 LINE 帳號」真正是誰，而不是隨便
          // 都當同一個訪客處理。登入完成後 LINE 會把使用者導回這一頁，
          // 屆時 isLoggedIn() 才會是 true，所以這裡先中斷，不往下跑（也不關掉 loading）。
          liff.login({ redirectUri: window.location.href });
          return;
        }

        const userProfile = await liff.getProfile();
        const activeProfile = {
          userId: userProfile.userId,
          displayName: userProfile.displayName,
          pictureUrl: userProfile.pictureUrl,
        };
        setLineProfile(activeProfile);
        // 開卡表單的「暱稱」欄位預設帶入 LINE 名稱，客人可以直接改成自己想顯示的名字
        setRegNickname(activeProfile.displayName);

        const idToken = getIdToken();
        if (!idToken) return; // token 過期，正在重新登入

        // 伺服器先驗證 ID token，再用驗證出來的 LINE userId 查這位客人自己的那一筆，
        // 拿別人的 userId 也查不到別人的資料（詳見 supabase/sql/020_member_line_token_auth.sql）。
        const { data, error } = await supabase.rpc('member_get_card', { p_id_token: idToken });

        if (error) {
          console.error('member_get_card failed:', error);
          setAuthError(error.message);
        } else if (data && data.length > 0) {
          setProfile(data[0]);
          loadBookings();
        }
      } catch (err) {
        // 以前這裡會 fallback 成共用的 dev_test_user_001，LIFF 一失敗所有客人就會共用同一張卡。
        // 現在一律停在錯誤畫面，請客人從 LINE 重新開啟。
        console.error('LIFF init failed:', err);
        setAuthError(err instanceof Error ? err.message : String(err));
      }

      setLoading(false);
    };

    initLiff();
  }, []);

  const loadBookings = async () => {
    const idToken = getIdToken();
    if (!idToken) return;
    const { data, error } = await supabase.rpc('member_get_bookings', { p_id_token: idToken });
    if (error) {
      console.error('get_my_bookings failed:', error);
    } else {
      setBookings(data || []);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!lineProfile) {
      alert('無法取得使用者資訊，請重新整理！');
      return;
    }

    // 未滿 18 歲不開放註冊。資料庫也有同樣的檢查（見
    // supabase/sql/006_require_adult_member.sql），這裡只是讓客人
    // 馬上看到提示，不用等送出才被伺服器擋下來。
    const birthDate = new Date(Number(birthYear), Number(birthMonth) - 1, Number(birthDay));
    const today = new Date();
    let age = today.getFullYear() - birthDate.getFullYear();
    const hasHadBirthdayThisYear =
      today.getMonth() > birthDate.getMonth() ||
      (today.getMonth() === birthDate.getMonth() && today.getDate() >= birthDate.getDate());
    if (!hasHadBirthdayThisYear) age -= 1;

    if (age < 18) {
      alert('很抱歉，未滿 18 歲無法開通 VIP 會員卡。');
      return;
    }

    setSubmitting(true);
    try {
      // 開卡改走安全函式 register_member（見 supabase/sql/015_rate_limits.sql）：
      // 會員代碼、撞號重試、擋重複開卡、擋短時間大量開卡，全部在伺服器端處理，
      // 不再相信前端直接對 members 表 insert 傳來的內容。
      // 力道偏好、加強/避開部位、香氣偏好、互動風格這些體驗偏好，
      // 客人開卡當下不用填，只能由店員之後在 /admin 後台幫忙補上。
      const idToken = getIdToken();
      if (!idToken) return;
      const { data, error } = await supabase.rpc('member_register', {
        p_id_token: idToken,
        p_display_name: regNickname,
        p_real_name: realName,
        p_phone: phone,
        p_birth_month: Number(birthMonth),
        p_birth_day: Number(birthDay),
        p_birth_year: Number(birthYear),
      });

      if (error || !data || data.length === 0) {
        const friendlyMessage = error?.message.includes('at least 18 years old')
          ? '很抱歉，未滿 18 歲無法開通 VIP 會員卡。'
          : error?.message || '開卡失敗，請稍後再試';
        alert('開卡失敗：' + friendlyMessage);
        console.error(error);
      } else {
        setProfile(data[0]);
      }
    } catch (err: any) {
      alert('連線失敗：' + (err.message || '請檢查網路與資料庫設定'));
      console.error(err);
    } finally {
      setSubmitting(false);
    }
  };

  const handleNicknameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || profile.nickname_locked) return;

    const trimmed = nicknameInput.trim();
    if (!trimmed) return;

    setNicknameSubmitting(true);
    try {
      // 安全函式在伺服器端強制檢查 id + line_user_id 都要對得上，而且還沒改過，
      // 就算有人繞過前端 UI 直接呼叫，也改不了別人的資料、也改不了第二次。
      const idToken = getIdToken();
      if (!idToken) return;
      const { data, error } = await supabase.rpc('member_update_nickname', {
        p_id_token: idToken,
        p_new_name: trimmed,
      });

      if (error) {
        alert('更新暱稱失敗：' + error.message);
        console.error(error);
      } else if (data && data.length > 0) {
        setProfile(data[0]);
        setEditingNickname(false);
      } else {
        alert('暱稱已經修改過一次了，無法再次修改。');
        setEditingNickname(false);
      }
    } catch (err: any) {
      alert('連線失敗：' + (err.message || '請稍後再試'));
      console.error(err);
    } finally {
      setNicknameSubmitting(false);
    }
  };

  const handleBookingSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile) return;

    if (!bookingForm.time) {
      alert('請選擇預約時段');
      return;
    }

    setBookingSubmitting(true);
    try {
      // 人員用固定代號送出（名字以後改了也對得上），名字另外附上給後台 / 通知顯示
      const therapist = activeTherapists.find((t) => t.id === bookingForm.therapist);
      const idToken = getIdToken();
      if (!idToken) return;
      const { data, error } = await supabase.rpc('member_submit_booking', {
        p_id_token: idToken,
        p_preferred_date: bookingForm.date,
        p_preferred_time: bookingForm.time,
        p_service_item: bookingForm.service,
        p_therapist_preference: therapist?.name ?? null,
        p_therapist_id: therapist?.id ?? null,
        p_note: bookingForm.note || null,
      });

      if (error) {
        alert('預約送出失敗：' + error.message);
        console.error(error);
      } else {
        setBookings((prev) => [...(data || []), ...prev]);
        setShowBookingForm(false);
        setBookingForm({ date: '', time: '', service: content.services?.[0]?.name || '', therapist: '', note: '' });
        alert('預約請求已送出，我們會盡快與您確認時段！');
      }
    } catch (err: any) {
      alert('連線失敗：' + (err.message || '請稍後再試'));
      console.error(err);
    } finally {
      setBookingSubmitting(false);
    }
  };

  const handleCancelBooking = async (id: string) => {
    if (!profile) return;
    if (!window.confirm('確定要取消這筆預約請求嗎？')) return;

    let idToken: string | null;
    try {
      idToken = getIdToken();
    } catch (err: any) {
      alert('取消失敗：' + (err.message || '請重新開啟頁面'));
      return;
    }
    if (!idToken) return;

    const { data, error } = await supabase.rpc('member_cancel_booking', {
      p_id_token: idToken,
      p_id: id,
    });

    if (error) {
      alert('取消失敗：' + error.message);
      console.error(error);
    } else if (data && data.length > 0) {
      setBookings((prev) => prev.map((b) => (b.id === id ? data[0] : b)));
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#0b1523] flex flex-col items-center justify-center text-[#d4af37]">
        <div className="w-10 h-10 border-2 border-[#d4af37] border-t-transparent rounded-full animate-spin mb-4"></div>
        <p className="tracking-widest text-sm text-neutral-400">正在連接 Lounge VIP 系統...</p>
      </div>
    );
  }

  if (authError) {
    return (
      <div className="min-h-screen bg-[#0b1523] flex flex-col items-center justify-center text-center px-6 text-neutral-300">
        <p className="text-[#d4af37] tracking-widest text-sm mb-3">無法透過 LINE 登入</p>
        <p className="text-sm text-neutral-400 mb-6 leading-relaxed">
          請從 LINE 官方帳號的選單重新開啟會員頁。
          <br />
          如果一直出現這個畫面，請聯絡店家。
        </p>
        <button
          onClick={() => window.location.reload()}
          className="px-5 py-2 rounded-lg border border-[#d4af37]/60 text-[#d4af37] text-sm hover:bg-[#d4af37]/10"
        >
          重新整理
        </button>
        <p className="mt-6 text-[11px] text-neutral-600 break-all">{authError}</p>
      </div>
    );
  }

  const birthdayText = profile
    ? profile.birth_month && profile.birth_day
      ? `${profile.birth_year ? profile.birth_year + ' 年 ' : ''}${profile.birth_month} 月 ${profile.birth_day} 日`
      : '未填寫'
    : '';

  return (
    <main className="min-h-screen bg-[#0a1420] text-neutral-200 flex items-center justify-center p-4 py-10">
      <div className="w-full max-w-md bg-gradient-to-b from-[#152236] to-[#0d1726] border border-[#2b4670] rounded-2xl shadow-2xl p-6 relative overflow-hidden">
        <div className="absolute -top-24 -right-24 w-48 h-48 bg-[#d4af37]/10 rounded-full blur-3xl pointer-events-none"></div>

        <div className="flex items-center justify-between border-b border-neutral-800 pb-4 mb-6">
          <div className="flex items-center gap-3">
            {lineProfile?.pictureUrl ? (
              <img src={lineProfile.pictureUrl} alt="Avatar" className="w-10 h-10 rounded-full border border-[#d4af37]/40 object-cover" />
            ) : (
              <div className="w-10 h-10 rounded-full bg-[#213759] border border-[#d4af37]/40 flex items-center justify-center text-[#d4af37]">
                <User size={20} />
              </div>
            )}
            <div>
              <div className="flex items-center gap-1.5">
                <BrandMark className="h-6 w-6 text-[#d4af37]" />
                <h1 className="font-serif tracking-widest text-[#f5e6c8] text-lg font-bold">Lounge Spa</h1>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1 text-[#d4af37] bg-[#d4af37]/10 px-2.5 py-1 rounded-full text-xs font-semibold">
            <Crown size={14} />
            <span>{profile?.vip_level || 'GUEST'}</span>
          </div>
        </div>

        {profile && canBook && (
          <div className="flex items-center gap-1 border-b border-neutral-800 mb-5">
            {(
              [
                ['card', '會員卡'],
                ['booking', '預約'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors cursor-pointer ${
                  activeTab === key
                    ? 'border-[#d4af37] text-[#f5e6c8]'
                    : 'border-transparent text-neutral-500 hover:text-neutral-300'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {!profile ? (
          <form onSubmit={handleRegister} className="space-y-5">
            <div className="text-center mb-2">
              <Sparkles className="w-8 h-8 text-[#d4af37] mx-auto mb-2" />
              <h2 className="text-base font-semibold text-neutral-100">開通專屬 VIP 黑卡</h2>
              <p className="text-xs text-neutral-400 mt-1">完善資料即可享有專屬貴賓禮遇</p>
            </div>

            <div>
              <label className="text-xs text-neutral-400 flex items-center gap-1.5 mb-1.5">
                <User size={14} /> 真實姓名
                <span className="text-neutral-600">（開通後無法修改，請務必填寫正確）</span>
              </label>
              <input
                type="text"
                required
                value={realName}
                onChange={(e) => setRealName(e.target.value)}
                placeholder="請輸入真實姓名"
                className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-3.5 py-2.5 text-sm text-neutral-100 focus:outline-none focus:border-[#d4af37]"
              />
            </div>

            <div>
              <label className="text-xs text-neutral-400 flex items-center gap-1.5 mb-1.5">
                <Sparkles size={14} /> 暱稱
              </label>
              <input
                type="text"
                required
                value={regNickname}
                onChange={(e) => setRegNickname(e.target.value)}
                placeholder="例如：王小明"
                className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-3.5 py-2.5 text-sm text-neutral-100 focus:outline-none focus:border-[#d4af37]"
              />
            </div>

            <div>
              <label className="text-xs text-neutral-400 flex items-center gap-1.5 mb-1.5">
                <Phone size={14} /> 手機號碼
                <span className="text-neutral-600">（開通後無法修改）</span>
              </label>
              <input
                type="tel"
                required
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="0912345678"
                className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-3.5 py-2.5 text-sm text-neutral-100 focus:outline-none focus:border-[#d4af37]"
              />
            </div>

            <div>
              <label className="text-xs text-neutral-400 flex items-center gap-1.5 mb-1.5">
                <Calendar size={14} /> 生日
                <span className="text-neutral-600">（開通後無法修改，須年滿 18 歲才能開卡）</span>
              </label>
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="number"
                  required
                  min={1900}
                  max={new Date().getFullYear()}
                  placeholder="年"
                  value={birthYear}
                  onChange={(e) => setBirthYear(e.target.value)}
                  className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-3 py-2.5 text-sm text-neutral-100 focus:outline-none focus:border-[#d4af37]"
                />
                <input
                  type="number"
                  required
                  min={1}
                  max={12}
                  placeholder="月"
                  value={birthMonth}
                  onChange={(e) => setBirthMonth(e.target.value)}
                  className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-3 py-2.5 text-sm text-neutral-100 focus:outline-none focus:border-[#d4af37]"
                />
                <input
                  type="number"
                  required
                  min={1}
                  max={31}
                  placeholder="日"
                  value={birthDay}
                  onChange={(e) => setBirthDay(e.target.value)}
                  className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-3 py-2.5 text-sm text-neutral-100 focus:outline-none focus:border-[#d4af37]"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full mt-6 bg-gradient-to-r from-[#d4af37] to-[#aa8024] hover:brightness-110 text-black font-semibold py-3 rounded-lg text-sm tracking-wider transition-all duration-200 cursor-pointer disabled:opacity-50"
            >
              {submitting ? '開卡處理中...' : '開通 VIP 會員卡'}
            </button>
          </form>
        ) : activeTab === 'card' || !canBook ? (
          <div className="space-y-6 text-center">
            <div>
              {editingNickname ? (
                <form onSubmit={handleNicknameSubmit} className="flex items-center justify-center gap-2">
                  <input
                    type="text"
                    required
                    autoFocus
                    maxLength={20}
                    value={nicknameInput}
                    onChange={(e) => setNicknameInput(e.target.value)}
                    className="flex-1 max-w-[180px] bg-[#1c2f4a] border border-neutral-700 rounded-lg px-3 py-1.5 text-sm text-neutral-100 focus:outline-none focus:border-[#d4af37]"
                  />
                  <button
                    type="submit"
                    disabled={nicknameSubmitting}
                    className="text-xs px-3 py-1.5 rounded-lg bg-gradient-to-r from-[#d4af37] to-[#aa8024] text-black font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    {nicknameSubmitting ? '儲存中...' : '儲存'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingNickname(false)}
                    className="text-xs px-3 py-1.5 rounded-lg border border-neutral-700 text-neutral-400 cursor-pointer"
                  >
                    取消
                  </button>
                </form>
              ) : (
                <div className="flex items-center justify-center gap-2">
                  <span className="text-sm font-medium text-neutral-100">{profile.display_name}</span>
                  {!profile.nickname_locked && (
                    <button
                      type="button"
                      onClick={() => {
                        setNicknameInput(profile.display_name);
                        setEditingNickname(true);
                      }}
                      className="flex items-center gap-1 text-[11px] text-[#d4af37] cursor-pointer"
                    >
                      <Pencil size={11} /> 編輯暱稱
                    </button>
                  )}
                </div>
              )}
              {profile.nickname_locked && (
                <p className="text-[11px] text-neutral-500 mt-1">暱稱僅能修改一次，如需再次變更請洽門市</p>
              )}
            </div>

            <div className="p-6 bg-gradient-to-br from-[#1e3252] to-[#111c2f] border border-[#d4af37]/30 rounded-xl shadow-lg relative">
              <div className="bg-white p-3.5 rounded-lg inline-block shadow-inner">
                <QRCodeSVG
                  value={`${window.location.origin}/admin?code=${encodeURIComponent(profile.member_code)}`}
                  size={168}
                  level="H"
                  includeMargin={false}
                />
              </div>

              <div className="mt-4">
                <p className="text-xs text-neutral-400 tracking-widest uppercase">Member Code</p>
                <p className="font-mono text-lg font-bold text-[#f5e6c8] tracking-widest mt-0.5">{profile.member_code}</p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-left">
              <div className="bg-[#1a2941] p-3 rounded-lg border border-neutral-800">
                <p className="text-[11px] text-neutral-400">真實姓名</p>
                <p className="text-sm font-semibold text-neutral-200 mt-0.5">{profile.real_name}</p>
              </div>
              <div className="bg-[#1a2941] p-3 rounded-lg border border-neutral-800">
                <p className="text-[11px] text-neutral-400">生日</p>
                <p className="text-sm font-semibold text-neutral-200 mt-0.5">{birthdayText}</p>
              </div>
            </div>

            {(profile.pressure_preference ||
              profile.interaction_style ||
              profile.focus_areas.length > 0 ||
              profile.avoid_areas.length > 0 ||
              profile.aroma_preference.length > 0) && (
              <div className="text-left space-y-2 bg-[#1a2941] p-4 rounded-lg border border-neutral-800">
                <p className="text-[11px] text-neutral-400 uppercase tracking-widest">我的體驗偏好</p>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    profile.pressure_preference,
                    profile.interaction_style,
                    ...profile.focus_areas,
                    ...profile.avoid_areas,
                    ...profile.aroma_preference,
                  ]
                    .filter(Boolean)
                    .map((tag) => (
                      <span
                        key={tag}
                        className="text-[11px] px-2.5 py-1 rounded-full border border-[#d4af37]/30 text-[#d4af37] bg-[#d4af37]/5"
                      >
                        {tag}
                      </span>
                    ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="text-left bg-[#1a2941] p-4 rounded-lg border border-neutral-800 space-y-3">
              <p className="text-[11px] text-neutral-400 uppercase tracking-widest">預約服務</p>

              {!showBookingForm && (
                <button
                  type="button"
                  onClick={() => setShowBookingForm(true)}
                  className="w-full flex items-center justify-center gap-2 bg-gradient-to-r from-[#d4af37] to-[#aa8024] hover:brightness-110 text-black font-semibold py-3 rounded-lg text-sm tracking-wider transition-all duration-200 cursor-pointer"
                >
                  <CalendarPlus size={16} /> 我要預約
                </button>
              )}

              {showBookingForm && (
                <form onSubmit={handleBookingSubmit} className="space-y-2.5 border-b border-neutral-800 pb-3.5">
                  <div className="min-w-0">
                    <label className="text-[10px] text-neutral-500 mb-1 block">預約日期</label>
                    <input
                      type="date"
                      required
                      min={taipeiNow().date}
                      max={addDays(taipeiNow().date, BOOKING_WINDOW_DAYS)}
                      value={bookingForm.date}
                      onChange={(e) => setBookingForm((f) => ({ ...f, date: e.target.value }))}
                      className="w-full min-w-0 bg-[#1c2f4a] border border-neutral-700 rounded-lg px-2.5 py-2 text-xs text-neutral-100 focus:outline-none focus:border-[#d4af37]"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-neutral-500 mb-1 block">指定人員</label>
                    <select
                      value={bookingForm.therapist}
                      onChange={(e) => setBookingForm((f) => ({ ...f, therapist: e.target.value }))}
                      className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-2.5 py-2 text-xs text-neutral-100 focus:outline-none focus:border-[#d4af37]"
                    >
                      <option value="">不指定人員</option>
                      {bookingOptions?.therapists.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}（{t.no}）{t.hours && `・${t.hours}`}
                        </option>
                      ))}
                    </select>
                  </div>
                  {bookingForm.date && (
                    <p className="text-[10px] text-neutral-500">
                      {scheduleLoading
                        ? '讀取班表中...'
                        : scheduleError
                          ? scheduleError
                          : bookingOptions && bookingOptions.times.length === 0
                            ? '這天目前沒有可預約的時段，請選擇其他日期'
                            : '只會列出當天有排班、時段還空著的人員'}
                    </p>
                  )}
                  <div className="min-w-0">
                    <label className="text-[10px] text-neutral-500 mb-1 block">預約時段</label>
                    <select
                      required
                      value={bookingForm.time}
                      disabled={!bookingOptions || bookingOptions.times.length === 0}
                      onChange={(e) => setBookingForm((f) => ({ ...f, time: e.target.value }))}
                      className="w-full min-w-0 bg-[#1c2f4a] border border-neutral-700 rounded-lg px-2.5 py-2 text-xs text-neutral-100 focus:outline-none focus:border-[#d4af37] disabled:opacity-50"
                    >
                      <option value="">{bookingForm.date ? '選擇時段' : '請先選日期'}</option>
                      {bookingOptions?.times.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-[10px] text-neutral-500 mb-1 block">服務項目</label>
                    <select
                      value={bookingForm.service}
                      onChange={(e) => setBookingForm((f) => ({ ...f, service: e.target.value }))}
                      className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-2.5 py-2 text-xs text-neutral-100 focus:outline-none focus:border-[#d4af37]"
                    >
                      {content.services?.map((s: any) => (
                        <option key={s.name} value={s.name}>
                          {s.name}（{s.min}）
                        </option>
                      ))}
                    </select>
                  </div>
                  <textarea
                    value={bookingForm.note}
                    onChange={(e) => setBookingForm((f) => ({ ...f, note: e.target.value }))}
                    placeholder="備註（例如：時段可彈性調整）"
                    rows={2}
                    className="w-full bg-[#1c2f4a] border border-neutral-700 rounded-lg px-2.5 py-2 text-xs text-neutral-100 focus:outline-none focus:border-[#d4af37] resize-none"
                  />
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={bookingSubmitting}
                      className="flex-1 text-xs px-3 py-2 rounded-lg bg-gradient-to-r from-[#d4af37] to-[#aa8024] text-black font-semibold disabled:opacity-50 cursor-pointer"
                    >
                      {bookingSubmitting ? '送出中...' : '送出預約請求'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowBookingForm(false)}
                      className="text-xs px-3 py-2 rounded-lg border border-neutral-700 text-neutral-400 cursor-pointer"
                    >
                      取消
                    </button>
                  </div>
                  <p className="text-[10px] text-neutral-500">送出後為「待確認」狀態，我們會盡快與您確認實際時段。</p>
                </form>
              )}

              {bookings.length === 0 ? (
                !showBookingForm && <p className="text-xs text-neutral-500">目前沒有預約紀錄</p>
              ) : (
                <div className="space-y-2">
                  {bookings.map((b) => {
                    const status = BOOKING_STATUS_LABEL[b.status];
                    return (
                      <div key={b.id} className="bg-[#0f1a2b] border border-neutral-800 rounded-lg p-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 text-neutral-200">
                            <Clock3 size={12} className="text-neutral-500" />
                            {b.preferred_date}
                            {b.preferred_time && ` ${b.preferred_time}`}
                          </span>
                          <span className={`px-2 py-0.5 rounded-full border text-[10px] ${status.className}`}>
                            {status.label}
                          </span>
                        </div>
                        <p className="text-neutral-400 mt-1">{b.service_item}</p>
                        {b.status === 'pending' && (
                          <button
                            type="button"
                            onClick={() => handleCancelBooking(b.id)}
                            className="flex items-center gap-1 text-[10px] text-red-400 hover:text-red-300 mt-1.5 cursor-pointer"
                          >
                            <X size={10} /> 取消預約
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
