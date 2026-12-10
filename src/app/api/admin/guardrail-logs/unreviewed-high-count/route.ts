// 放置路徑：src/app/api/admin/guardrail-logs/unreviewed-high-count/route.ts
//
// GET /api/admin/guardrail-logs/unreviewed-high-count
//
// 只回傳一個數字：還沒審查的高風險（risk_tier='high'）guardrail_logs 筆數。
// 2026-11-26 會議要求「偵測到有風險內容要主動通知管理者」，選用免外部服務的
// 做法：AdminSidebar 在每個後台頁面輪詢這支 API，>0 就在「防護記錄」旁邊顯示
// 紅點數字。刻意拆成獨立、極輕量的 API（只有一個 count 查詢，不撈列表、
// 不 join users），因為側欄在每個後台頁面都會呼叫，不能跟主列表 API 一樣重。

import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin/requireAdmin';
import { supabaseAdmin } from '@/lib/supabase';
import type { ApiResponse } from '@/types';

export async function GET(request: NextRequest) {
  const { error: authError } = await requireAdmin(request);
  if (authError) return authError;

  try {
    const { count, error: queryError } = await supabaseAdmin
      .from('guardrail_logs')
      .select('*', { count: 'exact', head: true })
      .eq('reviewed', false)
      .eq('risk_tier', 'high');

    if (queryError) {
      console.error('[GET /api/admin/guardrail-logs/unreviewed-high-count] query failed:', queryError);
      return NextResponse.json<ApiResponse>(
        { data: null, error: '查詢失敗', timestamp: new Date().toISOString() },
        { status: 500 }
      );
    }

    return NextResponse.json<ApiResponse>({
      data: { unreviewed_high_count: count || 0 },
      error: null,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[GET /api/admin/guardrail-logs/unreviewed-high-count] unexpected error:', err);
    return NextResponse.json<ApiResponse>(
      { data: null, error: '伺服器錯誤', timestamp: new Date().toISOString() },
      { status: 500 }
    );
  }
}
