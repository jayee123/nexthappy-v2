// 放置路徑：src/components/admin/AdminSidebar.tsx
//
// 後台 sidebar 導航元件、用於 /admin/layout.tsx
//
// 8 個 nav links：Dashboard / 用戶 / Journey / 對話 / 主題 / 課程 / 未來規劃 / 系統設定
// 自動 highlight 當前 active 頁、含 footer 顯示 admin email + 登出

'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { MARKET_BASE_URL } from '@/lib/market';

// 2026-12-10 會議要求「偵測到高風險內容要主動通知管理者」，選用免外部服務的
// 做法：每 60 秒輪詢一次未審查高風險筆數，>0 就在「防護記錄」旁邊顯示紅點數字。
// 用極輕量的專用 API（src/app/api/admin/guardrail-logs/unreviewed-high-count），
// 不是每個後台頁面都重新跑一次完整的 guardrail logs 列表查詢。
const HIGH_RISK_POLL_MS = 60_000;

interface AdminSidebarProps {
  adminEmail: string;
  adminName: string | null;
}

const NAV = [
  { href: '/admin', icon: '📊', label: 'Dashboard' },
  { href: '/admin/users', icon: '👥', label: '學員管理' },
  { href: '/admin/journeys', icon: '🗺', label: 'Journey 管理' },
  { href: '/admin/conversations', icon: '💬', label: '對話歷史' },
  { href: '/admin/topics', icon: '📁', label: '諮詢主題' },
  { href: '/admin/course', icon: '📚', label: '課程內容' },
  // 邀請碼管理 2026-09-10 從側欄移除（Jeff）：發放/兌換一律在公版
  //（金流與試用架構定案 §01/§06）。唯讀歷史頁 /admin/invites 仍可直接輸網址查。
  // 訂閱管理 2026-09-29 整頁移除（Steve 09-28 §二、Jeff 同意）：方案由公版決定，
  // 私版不該有第二個入口改方案；它讀的 happy.users.current_plan 也是過期欄位。
  { href: '/admin/usage', icon: '📈', label: '用量 / 成本' },
  { href: '/admin/spec', icon: '📜', label: '規格文件' },
  { href: '/admin/roadmap', icon: '🗓', label: '未來規劃' },
  // 緊鄰「未來規劃」：guardrail-plan.html 是規劃文件、這頁是真正落地的 log 資料，放一起方便對照
  { href: '/admin/guardrail-logs', icon: '🛡', label: '防護記錄' },
  { href: '/admin/prompts', icon: '🤖', label: 'AI Prompt 程式碼' },
  { href: '/admin/settings', icon: '⚙️', label: '系統設定' },
];

export default function AdminSidebar({ adminEmail, adminName }: AdminSidebarProps) {
  const pathname = usePathname();
  const [unreviewedHighCount, setUnreviewedHighCount] = useState(0);

  useEffect(() => {
    let cancelled = false;

    async function poll() {
      try {
        const res = await fetch('/api/admin/guardrail-logs/unreviewed-high-count');
        const json = await res.json();
        if (!cancelled && res.ok && !json.error) {
          setUnreviewedHighCount(json.data.unreviewed_high_count || 0);
        }
      } catch {
        // fail-soft：輪詢失敗就維持上一次的數字，不影響側欄其他功能
      }
    }

    poll();
    const timer = setInterval(poll, HIGH_RISK_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  async function handleLogout() {
    // 清掉私版 session 後回到 NUWA（私版沒有自己的登入頁）
    await fetch('/api/auth/login', { method: 'DELETE' });
    window.location.href = MARKET_BASE_URL;
  }

  return (
    <aside className="w-56 bg-white border-r border-gray-200 flex flex-col shrink-0">
      {/* Header */}
      <div className="px-4 py-4 border-b border-gray-200">
        <Link href="/admin" className="block">
          <h1 className="font-bold text-gray-800 text-base">🛠 後台管理</h1>
          <p className="text-xs text-gray-400 mt-0.5">羽升幸福養成學苑</p>
        </Link>
      </div>

      {/* Nav */}
      <nav className="flex-1 overflow-y-auto py-2">
        <ul>
          {NAV.map((item) => {
            const active =
              pathname === item.href ||
              (item.href !== '/admin' && pathname.startsWith(item.href));
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  className={`flex items-center gap-2.5 px-4 py-2.5 text-sm transition-colors ${
                    active
                      ? 'bg-primary-50 text-primary-700 font-medium border-r-2 border-primary-600'
                      : 'text-gray-600 hover:bg-gray-50'
                  }`}
                >
                  <span className="text-base">{item.icon}</span>
                  <span>{item.label}</span>
                  {item.href === '/admin/guardrail-logs' && unreviewedHighCount > 0 && (
                    <span className="ml-auto inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1 rounded-full bg-red-600 text-white text-[11px] font-semibold">
                      {unreviewedHighCount}
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      {/* Footer */}
      <div className="border-t border-gray-200 px-4 py-3 text-xs">
        <div className="text-gray-700 font-medium truncate" title={adminName || adminEmail}>
          {adminName || adminEmail.split('@')[0]}
        </div>
        <div className="text-gray-400 truncate" title={adminEmail}>
          {adminEmail}
        </div>
        <div className="mt-2 flex gap-2">
          <Link href="/chat" className="text-primary-600 hover:text-primary-700">
            ← 回前台
          </Link>
          <span className="text-gray-300">|</span>
          <button onClick={handleLogout} className="text-gray-500 hover:text-gray-700">
            登出
          </button>
        </div>
      </div>
    </aside>
  );
}