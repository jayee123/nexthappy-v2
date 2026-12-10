// 放置路徑：src/app/api/ai/consultant/route.ts
//
// 功能：「我卡住了，幫我拆」模式的 API（v1.3.3b 重構：multi-thread + auto-titling）
//
// GET 模式（3 種）：
//   GET /api/ai/consultant                → 載入最新 active 主題（backward compat）
//   GET /api/ai/consultant?topic_id=xxx   → 載入指定主題完整對話
//   GET /api/ai/consultant?list=true      → 列出所有主題（sidebar 用、含 archived）
//
// POST 模式（3 種）：
//   POST /api/ai/consultant { message }                      → 繼續最新 active 主題（backward compat）
//   POST /api/ai/consultant { message, topic_id: xxx }       → 繼續指定主題
//   POST /api/ai/consultant { message, new_topic: true }     → 開新主題（autoTitle 自動命名）
//
// 對應：
//   Migration 006 (topic_title / topic_started_at / archived_at)
//   docs/v2.1-course-spec.md v1.3.3b
//   docs/architecture-phase-2-proposal.md §3

import { NextRequest, NextResponse } from 'next/server';
import { streamOpenAIChat } from '@/lib/ai/openai';
import { supabaseAdmin } from '@/lib/supabase';
import { getSessionFromRequest } from '@/lib/auth';
import {
  buildContextData,
  buildConsultantPrompt,
  buildConsultantLiteContextData,
  buildConsultantPromptLite,
  extractMbtiCodes,
} from '@/lib/ai/buildContext';
import { checkQuotaAvailable, recordUsage } from '@/lib/billing/quotas';
import { logGuardrailEventIfNeeded } from '@/lib/ai/guardrailLog';
import { getRecentGuardrailCorrections } from '@/lib/ai/guardrailCorrections';

const MODEL_NAME = 'gpt-4o';
import { generateTopicTitle } from '@/lib/ai/autoTitle';
import type { ChatMessage } from '@/types';

type ConvRecordSlim = { id: string; messages: ChatMessage[]; topic_title: string | null };

// Rate limiting
const rateLimitMap = new Map<string, { count: number; date: string }>();
function checkRateLimit(userId: string): boolean {
  const today = new Date().toISOString().split('T')[0];
  const current = rateLimitMap.get(userId);
  if (!current || current.date !== today) {
    rateLimitMap.set(userId, { count: 1, date: today });
    return true;
  }
  if (current.count >= 80) return false;
  current.count++;
  return true;
}

// =============================================================
// v1.4.x (6/10) Mode B Soft Landing — count prior AI messages
// 跨 topic 累計該 user 在 Mode B 已收 AI 回覆次數
// 給 buildConsultantPrompt 用、決定本次回覆是否要 hook MBTI/4S
// =============================================================

async function countPriorModeBAiMessages(userId: string): Promise<number> {
  try {
    const { data } = await supabaseAdmin
      .from('conversations')
      .select('messages')
      .eq('user_id', userId)
      .eq('context_type', 'consultant');

    if (!data) return 0;

    let aiMessageCount = 0;
    for (const conv of data) {
      const msgs = (conv.messages as ChatMessage[]) || [];
      for (const m of msgs) {
        if (m.role === 'assistant') aiMessageCount++;
      }
    }
    return aiMessageCount;
  } catch (err) {
    console.error('[countPriorModeBAiMessages]', err);
    return 0; // fail-soft、回 0 等於採最保守 vernacular 路徑
  }
}

// =============================================================
// persistConsultantTurn — 持久化 + autoTitle（success / guardrail-blocked 共用）
// 邏輯跟原本 POST 內 inline 的版本一致（v1.3.3b），抽出來是因為
// guardrail blocked 分支要存一模一樣的東西，不想整段複製一次。
// =============================================================

async function persistConsultantTurn(params: {
  convRecord: ConvRecordSlim | null;
  isNewTopic: boolean;
  userId: string;
  journeyId: string | null;
  messages: ChatMessage[];
  currentUserMessage: string;
}): Promise<string | null> {
  const { convRecord, isNewTopic, userId, journeyId, messages, currentUserMessage } = params;
  let savedConvId: string | null = null;

  if (convRecord && !isNewTopic) {
    // UPDATE 既有主題
    await supabaseAdmin
      .from('conversations')
      .update({ messages, updated_at: new Date().toISOString() })
      .eq('id', convRecord.id);
    savedConvId = convRecord.id;
  } else {
    // INSERT 新主題（topic_title 先 NULL、下面 autoTitle 補）
    const nowIso = new Date().toISOString();
    const { data: newConv, error: insertError } = await supabaseAdmin
      .from('conversations')
      .insert({
        user_id: userId,
        journey_id: journeyId,
        day_number: 0,
        context_type: 'consultant',
        messages,
        topic_title: null,
        topic_started_at: nowIso,
      })
      .select('id')
      .single();
    if (insertError) {
      console.error('[consultant/persist INSERT]', insertError);
    }
    savedConvId = newConv?.id || null;
  }

  // 新主題、或既有主題還沒有標題時，都用「這一句」再試一次下標
  const needsTitle = isNewTopic || !convRecord?.topic_title;
  if (savedConvId && needsTitle) {
    try {
      const title = await generateTopicTitle(currentUserMessage);
      if (title) {
        await supabaseAdmin
          .from('conversations')
          .update({ topic_title: title })
          .eq('id', savedConvId);
      }
    } catch (titleErr) {
      console.error('[consultant/autoTitle]', titleErr);
    }
  }

  return savedConvId;
}

// =============================================================
// GET — 3 modes：list / specific / latest
// =============================================================

export async function GET(request: NextRequest) {
  try {
    const session = await getSessionFromRequest(request);
    if (!session) return NextResponse.json({ error: '請先登入' }, { status: 401 });

    const url = new URL(request.url);
    const topicId = url.searchParams.get('topic_id');
    const isList = url.searchParams.get('list') === 'true';
    const includeArchived = url.searchParams.get('include_archived') === 'true';

    // v1.3.4：改用 user_id-based query（work 在 trier + journey 兩種模式）
    const userId = session.userId;

    // ── Mode 1：列出所有主題（for sidebar）──
    if (isList) {
      let query = supabaseAdmin
        .from('conversations')
        .select('id, topic_title, topic_started_at, archived_at, messages, updated_at, created_at')
        .eq('user_id', userId)                  // v1.3.4：改 user_id-based
        .eq('context_type', 'consultant')
        .order('topic_started_at', { ascending: false, nullsFirst: false });

      if (!includeArchived) {
        query = query.is('archived_at', null);
      }

      const { data: topics } = await query;

      return NextResponse.json({
        topics: (topics || []).map(t => ({
          id: t.id,
          topic_title: t.topic_title || '新主題',
          topic_started_at: t.topic_started_at || t.created_at,
          archived_at: t.archived_at,
          message_count: Array.isArray(t.messages) ? (t.messages as ChatMessage[]).length : 0,
          last_updated_at: t.updated_at,
        })),
      });
    }

    // ── Mode 2：載入指定主題完整對話 ──
    if (topicId) {
      const { data: conv } = await supabaseAdmin
        .from('conversations')
        .select('*')
        .eq('id', topicId)
        .eq('user_id', userId)                  // v1.3.4：security 從 journey owner → user owner
        .eq('context_type', 'consultant')
        .maybeSingle();

      if (!conv) {
        return NextResponse.json({ error: '找不到主題', messages: [] }, { status: 404 });
      }

      return NextResponse.json({
        topic_id: conv.id,
        topic_title: conv.topic_title || '新主題',
        topic_started_at: conv.topic_started_at,
        archived_at: conv.archived_at,
        messages: conv.messages || [],
      });
    }

    // ── Mode 3：載入最新 active 主題（backward compat）──
    const { data: conv } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .eq('user_id', userId)                    // v1.3.4：改 user_id-based
      .eq('context_type', 'consultant')
      .is('archived_at', null)
      .order('topic_started_at', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle();

    return NextResponse.json({
      topic_id: conv?.id || null,
      topic_title: conv?.topic_title || null,
      messages: conv?.messages || [],
    });
  } catch (err) {
    console.error('[consultant/GET]', err);
    return NextResponse.json({ messages: [] });
  }
}

// =============================================================
// POST — multi-thread + autoTitle
// =============================================================

export async function POST(request: NextRequest) {
  try {
    const session = await getSessionFromRequest(request);
    if (!session) return NextResponse.json({ error: '請先登入' }, { status: 401 });

    if (!checkRateLimit(session.userId)) {
      return NextResponse.json({ error: '今日對話次數已達上限，明天再繼續吧！' }, { status: 429 });
    }

    // Phase 1A：訂閱方案額度檢查（BILLING_ENFORCEMENT=false 時永遠通過）
    const quotaCheck = await checkQuotaAvailable(session.userId);
    if (!quotaCheck.allowed) {
      return NextResponse.json({
        error: quotaCheck.user_message || '已達使用上限',
        quota_exceeded: true,
        quota_reason: quotaCheck.reason,
        usage: quotaCheck.usage,
      }, { status: 429 });
    }

    const body = await request.json();
    const {
      message,
      topic_id,
      new_topic = false,
    } = body as { message: string; topic_id?: string; new_topic?: boolean };

    if (!message?.trim()) return NextResponse.json({ error: '訊息不能為空' }, { status: 400 });

    // journey 變 optional——trier-first 場景 user 沒啟動 Mode A 也能用 Mode B
    const { data: journey } = await supabaseAdmin
      .from('journeys')
      .select('*')
      .eq('user_id', session.userId)
      .eq('is_active', true)
      .maybeSingle();

    // v1.3.4：改用 user_id-based 持久化（work 在 trier + journey 兩種模式）
    const userId = session.userId;

    // ── 載入既有對話（multi-thread routing）──
    let convRecord: ConvRecordSlim | null = null;
    let isNewTopic = new_topic === true;

    if (!isNewTopic && topic_id) {
      // 載入指定主題（v1.3.4：user_id-based、不分 trier / journey）
      const { data } = await supabaseAdmin
        .from('conversations')
        .select('id, messages, topic_title')
        .eq('id', topic_id)
        .eq('user_id', userId)                  // security
        .eq('context_type', 'consultant')
        .maybeSingle();
      convRecord = (data as ConvRecordSlim | null) ?? null;
      if (!convRecord) isNewTopic = true;       // 找不到 → 當新主題開（容錯）
    } else if (!isNewTopic) {
      // 預設：載入最新 active 主題（backward compat）
      const { data } = await supabaseAdmin
        .from('conversations')
        .select('id, messages, topic_title')
        .eq('user_id', userId)
        .eq('context_type', 'consultant')
        .is('archived_at', null)
        .order('topic_started_at', { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle();
      convRecord = (data as ConvRecordSlim | null) ?? null;
      if (!convRecord) isNewTopic = true;
    }

    const messages: ChatMessage[] = convRecord ? [...convRecord.messages] : [];

    // 加入新用戶訊息
    messages.push({
      role: 'user',
      content: message,
      timestamp: new Date().toISOString(),
    });

    // Guardrail 對話範疇防護（同 src/app/api/ai/chat/route.ts 的用法）
    // 兩軸分類：套話風險（P1，商業 IP 防護主線，含反問升級階梯）+ 主題相關性（P3，次要）
    // 設計決策（fail-open）：呼叫逾時或發生錯誤時放行、照常生成回覆，只記錄錯誤，
    // 不讓這層防護擋住「我卡住，幫我拆」這個核心諮詢功能。
    //
    // 套話中風險不是拒答：guardrailBlocked 維持 false，照常往下走正常的
    // AI 生成流程，只是額外帶上 guardrailMidRiskReply，在下面串流完真實回覆後
    // 接一句「裝傻＋確認」式的具體回答——先回答使用者的問題，不是把話題推開的
    // 反問句，也不會因為連續問了幾次就自動升級成拒答（2026-11-26 會議決議）。
    // 只有直接踩到高風險（或離題），才會 guardrailBlocked=true 完全拒答。
    let guardrailBlocked = false;
    let guardrailRefusalText = '這個話題我這邊沒辦法直接接，我們換個角度聊聊你現在卡住的地方，好嗎？';
    let guardrailMidRiskReply: string | null = null;
    const guardrailSessionKey = `${userId}:consultant`;
    try {
      const corrections = await getRecentGuardrailCorrections();
      const guardrailRes = await fetch(new URL('/api/guardrail-check', request.url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.GUARDRAIL_SERVICE_SECRET
            ? { Authorization: `Bearer ${process.env.GUARDRAIL_SERVICE_SECRET}` }
            : {}),
        },
        body: JSON.stringify({ message, session_key: guardrailSessionKey, corrections }),
        signal: AbortSignal.timeout(8000),
      });
      if (guardrailRes.ok) {
        const guardrailData = await guardrailRes.json();
        guardrailBlocked = !!guardrailData.blocked;
        if (guardrailData.refusal_text) {
          guardrailRefusalText = guardrailData.refusal_text;
        }
        if (typeof guardrailData.mid_risk_reply === 'string' && guardrailData.mid_risk_reply) {
          guardrailMidRiskReply = guardrailData.mid_risk_reply;
        }
        // 中高風險（套話 mid/high）才記 log 供人工審查，off_topic/relevant 不記
        if (typeof guardrailData.outcome === 'string') {
          void logGuardrailEventIfNeeded({
            outcome: guardrailData.outcome,
            userId,
            sessionKey: guardrailSessionKey,
            route: 'consultant',
            message,
            refusalText: guardrailBlocked ? guardrailRefusalText : guardrailMidRiskReply,
          });
        }
      } else {
        console.error('[ai/consultant] guardrail-check 回應非 200，fail-open 放行:', guardrailRes.status);
      }
    } catch (err) {
      console.error('[ai/consultant] guardrail-check 呼叫失敗，fail-open 放行:', err);
    }

    if (guardrailBlocked) {
      const refusalText = guardrailRefusalText;
      messages.push({
        role: 'assistant',
        content: refusalText,
        timestamp: new Date().toISOString(),
      });

      const savedConvId = await persistConsultantTurn({
        convRecord,
        isNewTopic,
        userId,
        journeyId: journey?.id || null,
        messages,
        currentUserMessage: message,
      });

      const blockedEncoder = new TextEncoder();
      const blockedStream = new ReadableStream({
        start(controller) {
          controller.enqueue(blockedEncoder.encode(`data: ${JSON.stringify({ text: refusalText })}\n\n`));
          if (savedConvId) {
            controller.enqueue(blockedEncoder.encode(
              `data: ${JSON.stringify({ topic_id: savedConvId, is_new_topic: isNewTopic })}\n\n`
            ));
          }
          controller.enqueue(blockedEncoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new NextResponse(blockedStream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        },
      });
    }

    // v1.2.1: message-level MBTI extraction
    const allMessageText = messages.map(m => m.content).join(' ');
    const declaredMbtis = extractMbtiCodes(allMessageText);

    // v1.4.x (6/10) Soft Landing：抓 user 跨 topic 累計 Mode B 已收 AI 回覆次數
    // 用途：feed 給 prompt、決定本次回覆是否要 hook MBTI/4S
    //   - count < 2 → 純日常語言、禁專有名詞
    //   - count ≥ 2 → AI 動態判斷時機 soft hook（user 自提則例外、立即可用）
    // 注意：此 request 的新 AI 回覆還沒寫進 DB、所以 count 自然不含、正確反映「之前」累計次數
    const modeBEngagementCount = await countPriorModeBAiMessages(session.userId);

    // v1.3.2a: 兩條 path 組 prompt
    let systemPrompt: string;
    if (journey) {
      const contextData = await buildContextData(journey.id, journey.current_day);
      if (!contextData) return NextResponse.json({ error: '無法載入旅程資料' }, { status: 500 });
      systemPrompt = buildConsultantPrompt(contextData, declaredMbtis, modeBEngagementCount);
    } else {
      const liteContext = await buildConsultantLiteContextData(session.userId);
      if (!liteContext) {
        return NextResponse.json({
          error: '請先完成 2 步快速設定（MBTI + 暱稱）才能開始諮詢',
          code: 'NEEDS_ONBOARDING',
        }, { status: 400 });
      }
      systemPrompt = buildConsultantPromptLite(liteContext, declaredMbtis, modeBEngagementCount);
    }

    // 呼叫 OpenAI API（Streaming）
    const openaiMessages = messages.slice(-30).map(m => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));

    const stream = streamOpenAIChat({
      model: MODEL_NAME,
      system: systemPrompt,
      messages: openaiMessages,
      maxTokens: 2500,
    });

    const encoder = new TextEncoder();
    const readable = new ReadableStream({
      async start(controller) {
        let fullResponse = '';
        let usage: { inputTokens: number; outputTokens: number } | null = null;

        try {
          for await (const chunk of stream) {
            if (chunk.text) {
              fullResponse += chunk.text;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: chunk.text })}\n\n`));
            }
            if (chunk.usage) usage = chunk.usage;
          }

          // 套話中風險：先回答完使用者的問題，再接一句「裝傻＋確認」式的具體回答
          if (guardrailMidRiskReply) {
            const appendText = `\n\n${guardrailMidRiskReply}`;
            fullResponse += appendText;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: appendText })}\n\n`));
          }

          messages.push({
            role: 'assistant',
            content: fullResponse,
            timestamp: new Date().toISOString(),
          });

          // ── 持久化 + Auto-title（v1.3.4 user_id-based；共用 persistConsultantTurn）──
          const savedConvId = await persistConsultantTurn({
            convRecord,
            isNewTopic,
            userId,
            journeyId: journey?.id || null,
            messages,
            currentUserMessage: message,
          });

          // 傳回 topic_id 給 client（用於 sidebar 即時更新 / continuation）
          if (savedConvId) {
            controller.enqueue(encoder.encode(
              `data: ${JSON.stringify({ topic_id: savedConvId, is_new_topic: isNewTopic })}\n\n`
            ));
          }

          // Phase 1A：精準 token usage tracking（fail-soft）
          try {
            recordUsage({
              userId: session.userId,
              conversationId: savedConvId,
              contextType: 'consultant',
              model: MODEL_NAME,
              inputTokens: usage?.inputTokens ?? 0,
              outputTokens: usage?.outputTokens ?? 0,
            }).catch(err => console.error('[ai/consultant] recordUsage failed:', err));
          } catch (err) {
            console.error('[ai/consultant] usage tracking failed:', err);
          }

          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        } catch (error) {
          console.error('[consultant/POST stream]', error);
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: '回應發生錯誤' })}\n\n`));
          controller.close();
        }
      },
    });

    return new NextResponse(readable, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  } catch (error) {
    console.error('[consultant/POST]', error);
    return NextResponse.json({ error: '伺服器錯誤' }, { status: 500 });
  }
}

// =============================================================
// PATCH — 改 topic_title / archive / restore（sidebar 用）
// =============================================================

export async function PATCH(request: NextRequest) {
  try {
    const session = await getSessionFromRequest(request);
    if (!session) return NextResponse.json({ error: '請先登入' }, { status: 401 });

    const body = await request.json();
    const { topic_id, topic_title, archive } = body as {
      topic_id: string;
      topic_title?: string;
      archive?: boolean; // true = archive、false = restore
    };

    if (!topic_id) return NextResponse.json({ error: '缺少 topic_id' }, { status: 400 });

    const updates: Record<string, string | null> = { updated_at: new Date().toISOString() };
    if (typeof topic_title === 'string') {
      // v1.3.4 hotfix：放寬 20→30、配合 frontend maxLength 一致、避免中文 IME 衝突
      updates.topic_title = topic_title.trim().slice(0, 30) || '新主題';
    }
    if (typeof archive === 'boolean') {
      updates.archived_at = archive ? new Date().toISOString() : null;
    }

    // v1.3.4：security 改 user_id-based（work 在 trier + journey）
    const { error } = await supabaseAdmin
      .from('conversations')
      .update(updates)
      .eq('id', topic_id)
      .eq('user_id', session.userId)
      .eq('context_type', 'consultant');

    if (error) {
      console.error('[consultant/PATCH]', error);
      return NextResponse.json({ error: '更新失敗' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('[consultant/PATCH]', err);
    return NextResponse.json({ error: '伺服器錯誤' }, { status: 500 });
  }
}
