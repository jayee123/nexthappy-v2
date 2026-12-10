import { NextRequest, NextResponse } from 'next/server';
import { streamOpenAIChat } from '@/lib/ai/openai';
import { supabaseAdmin } from '@/lib/supabase';
import { getSessionFromRequest } from '@/lib/auth';
import { buildContextData, buildSystemPrompt } from '@/lib/ai/buildContext';
import { addPoints, POINT_RULES } from '@/lib/points';
import { checkQuotaAvailable, recordUsage } from '@/lib/billing/quotas';
import { logGuardrailEventIfNeeded } from '@/lib/ai/guardrailLog';
import { getRecentGuardrailCorrections } from '@/lib/ai/guardrailCorrections';
import type { ChatMessage, ContextType } from '@/types';

const MODEL_NAME = 'gpt-4o';

// Rate limiting: 每用戶每天最多 50 次呼叫（簡易實作）
const rateLimitMap = new Map<string, { count: number; date: string }>();

function checkRateLimit(userId: string): boolean {
  const today = new Date().toISOString().split('T')[0];
  const current = rateLimitMap.get(userId);

  if (!current || current.date !== today) {
    rateLimitMap.set(userId, { count: 1, date: today });
    return true;
  }

  if (current.count >= 50) return false;

  current.count++;
  return true;
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSessionFromRequest(request);
    if (!session) {
      return NextResponse.json({ error: '請先登入' }, { status: 401 });
    }

    if (!checkRateLimit(session.userId)) {
      return NextResponse.json({ error: '今日對話次數已達上限（50次），明天再繼續吧！' }, { status: 429 });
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
    const { message, context_type = 'realtime' } = body as {
      message: string;
      context_type?: ContextType;
    };

    // 取得旅程
    const { data: journey } = await supabaseAdmin
      .from('journeys')
      .select('*')
      .eq('user_id', session.userId)
      .eq('is_active', true)
      .single();

    if (!journey) {
      return NextResponse.json({ error: '找不到進行中的旅程' }, { status: 404 });
    }

    const dayNumber = journey.current_day;

    // 取得或建立今日對話
    // Bug #2 follow-up: 改 .single() → .order().limit(1).maybeSingle()
    //   - .single() 在 0 row 或 >1 row 都 error、會誤觸 INSERT 路徑
    //   - 一旦有重複 row（race / 歷史殘留）、每次對話都會 INSERT 新 row、runaway
    //   - .maybeSingle() 在 0 row 返 null、不 error；.limit(1).order(desc) 確保拿最新
    let { data: convRecord } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .eq('journey_id', journey.id)
      .eq('day_number', dayNumber)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const messages: ChatMessage[] = (convRecord?.messages as ChatMessage[]) || [];

    // 加入用戶訊息
    const newUserMessage: ChatMessage = {
      role: 'user',
      content: message,
      timestamp: new Date().toISOString(),
    };
    messages.push(newUserMessage);

    // Guardrail 對話範疇防護（Vercel Python Function，api/guardrail-check.py）
    // 兩軸分類：套話風險（P1，商業 IP 防護主線，含反問升級階梯）+ 主題相關性（P3，次要）
    // 設計決策（fail-open）：呼叫逾時或發生錯誤時放行、照常生成回覆，只記錄錯誤，
    // 不讓這層防護擋住整個聊天功能。
    //
    // 套話中風險不是拒答：guardrailBlocked 維持 false，照常往下走正常的
    // AI 生成流程，只是額外帶上 guardrailMidRiskReply，在下面串流完真實回覆後
    // 接一句「裝傻＋確認」式的具體回答——先回答使用者的問題，不是把話題推開的
    // 反問句，也不會因為連續問了幾次就自動升級成拒答（2026-11-26 會議決議）。
    // 只有直接踩到高風險（或離題），才會 guardrailBlocked=true 完全拒答。
    let guardrailBlocked = false;
    let guardrailRefusalText = '這個話題我目前沒辦法直接回應，我們換個角度聊聊你今天的心情，或是今天的練習內容好嗎？';
    let guardrailMidRiskReply: string | null = null;
    const guardrailSessionKey = `${session.userId}:chat`;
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
            userId: session.userId,
            sessionKey: guardrailSessionKey,
            route: 'chat',
            message,
            refusalText: guardrailBlocked ? guardrailRefusalText : guardrailMidRiskReply,
          });
        }
      } else {
        console.error('[ai/chat] guardrail-check 回應非 200，fail-open 放行:', guardrailRes.status);
      }
    } catch (err) {
      console.error('[ai/chat] guardrail-check 呼叫失敗，fail-open 放行:', err);
    }

    if (guardrailBlocked) {
      const refusalText = guardrailRefusalText;
      const assistantMessage: ChatMessage = {
        role: 'assistant',
        content: refusalText,
        timestamp: new Date().toISOString(),
      };
      messages.push(assistantMessage);

      if (convRecord) {
        await supabaseAdmin
          .from('conversations')
          .update({ messages, updated_at: new Date().toISOString() })
          .eq('id', convRecord.id);
      } else {
        await supabaseAdmin.from('conversations').insert({
          user_id: session.userId,
          journey_id: journey.id,
          day_number: dayNumber,
          context_type,
          source: 'text',
          messages,
        });
      }

      const blockedEncoder = new TextEncoder();
      const blockedStream = new ReadableStream({
        start(controller) {
          controller.enqueue(blockedEncoder.encode(`data: ${JSON.stringify({ text: refusalText })}\n\n`));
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

    // 組裝 Context
    const contextData = await buildContextData(journey.id, dayNumber);
    if (!contextData) {
      return NextResponse.json({ error: '無法載入今日課程' }, { status: 500 });
    }
    const systemPrompt = buildSystemPrompt(contextData);

    // 呼叫 OpenAI API（Streaming）
    const openaiMessages = messages.slice(-20).map(m => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));

    const stream = streamOpenAIChat({
      model: MODEL_NAME,
      system: systemPrompt,
      messages: openaiMessages,
      maxTokens: 1500,
    });

    // 建立 SSE 回應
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

          // 儲存完整對話
          const assistantMessage: ChatMessage = {
            role: 'assistant',
            content: fullResponse,
            timestamp: new Date().toISOString(),
          };
          messages.push(assistantMessage);

          if (convRecord) {
            const { error: updateError } = await supabaseAdmin
              .from('conversations')
              .update({ messages, updated_at: new Date().toISOString() })
              .eq('id', convRecord.id);
            if (updateError) {
              console.error('[ai/chat] conversation UPDATE failed:', updateError);
            }
          } else {
            // Bug #2 fix: 補 user_id（NOT NULL、無 default、之前 silent insert fail）
            // 補 source（有 default 'text'、explicit 寫出避免日後 schema 改動踩雷）
            // 加 error log（之前 silent fail 是因為沒檢查 .insert() 的 error）
            const { error: insertError } = await supabaseAdmin
              .from('conversations')
              .insert({
                user_id: session.userId,
                journey_id: journey.id,
                day_number: dayNumber,
                context_type,
                source: 'text',
                messages,
              });
            if (insertError) {
              console.error('[ai/chat] conversation INSERT failed:', insertError);
            }
          }

          // 加入 AI 諮詢積分
          await addPoints(journey.id, POINT_RULES.AI_CONSULT);

          // Phase 1A：精準 token usage tracking（fail-soft）
          try {
            recordUsage({
              userId: session.userId,
              conversationId: convRecord?.id ?? null,
              contextType: context_type,
              model: MODEL_NAME,
              inputTokens: usage?.inputTokens ?? 0,
              outputTokens: usage?.outputTokens ?? 0,
            }).catch(err => console.error('[ai/chat] recordUsage failed:', err));
          } catch (err) {
            console.error('[ai/chat] usage tracking failed:', err);
          }

          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        } catch (error) {
          console.error('Stream error:', error);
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
    console.error('Chat error:', error);
    return NextResponse.json({ error: '伺服器錯誤' }, { status: 500 });
  }
}
