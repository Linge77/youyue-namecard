/* EdgeOne Pages Edge Function: POST /api/translate
   基于国内免费开源大语言模型（默认 Qwen/Qwen3-8B）进行粤语口语 <-> 标准书面中文、
   简体/繁体规范整理或英文翻译，严格保持逐行时间轴 1 对 1 对齐。 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, X-Api-Base',
};

const MODE_PROMPTS = {
  to_mandarin:
    '你是专业粤语与中文影视字幕校对翻译专家。请将下方带编号的字幕（可能含粤语口语如“佢/唔/咗/喺/点解/冇/嘅”或普通话口语）逐条整理并翻译为自然、流畅、准确的【标准书面简体中文】字幕。修正同音错别字，保持原意、语气简洁，适合短视频字幕阅读。',
  to_cantonese_hans:
    '你是专业粤语短视频字幕校对专家。请将下方带编号的字幕逐条整理为地道自然的【简体粤语口语】字幕（如“佢、唔、咗、喺、冇、嘅、点解”等规范粤语用字），修正语音识别同音错字，保持口语自然流畅。',
  to_cantonese_hant:
    '你是專業粵語短視頻字幕校對專家。請將下方帶編號的字幕逐條整理為地道自然的【繁體粵語口語】字幕（港粵通用規範用字，如「佢、唔、咗、喺、冇、嘅、點解」），修正語音識別同音錯字，保持簡潔流暢。',
  polish_zh:
    '你是专业短视频字幕校对编辑。请对下方带编号的字幕进行断句润色、补充恰当标点并修正同音错别字，保留原本语言风格（普通话或粤语均不强行改语种），不要删减或合并条目。',
  to_en:
    'You are a professional subtitle translator fluent in Mandarin Chinese, Cantonese, and English. Translate each numbered subtitle line below into concise, natural English suitable for video subtitles.',
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function sanitizeApiBase(rawBase) {
  const fallback = 'https://api.siliconflow.cn/v1';
  if (!rawBase || typeof rawBase !== 'string') return fallback;
  try {
    const u = new URL(rawBase.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fallback;
    return u.href.replace(/\/+$/, '');
  } catch (_) {
    return fallback;
  }
}

function parseNumberedOutput(content, items) {
  const cleaned = String(content || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

  const map = new Map();
  const lines = cleaned.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*(?:\[(\d+)\]\s*[|.:：、\-)]*\s*|(\d+)\s*[|.:：、\-)]\s*)(.*)$/);
    if (m) {
      map.set(Number(m[1] || m[2]), m[3].trim());
    }
  }

  return items.map((item, idx) => {
    const num = idx + 1;
    const translated = map.has(num) ? map.get(num) : item.text;
    return { id: item.id, translated };
  });
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost(context) {
  const env = (context && context.env) || {};
  const req = context.request;

  const headerKey = (req.headers.get('x-api-key') || '').trim();
  const authHeader = (req.headers.get('authorization') || '').trim();
  const bearerKey = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const apiKey = headerKey || bearerKey || (env.SILICONFLOW_API_KEY || '').trim();

  if (!apiKey) {
    return jsonResp(
      {
        success: false,
        code: 'NO_API_KEY',
        detail:
          '云端尚未配置免费的硅基流动 API Key（环境变量 SILICONFLOW_API_KEY）。请在 EdgeOne Pages 配置环境变量，或在下方「开源字幕引擎设置」填写免费 API Key。',
      },
      400
    );
  }

  try {
    const body = await req.json();
    const items = Array.isArray(body && body.items) ? body.items : [];
    if (!items.length) {
      return jsonResp({ success: false, detail: '没有需要翻译或整理的字幕条目' }, 400);
    }

    const mode = MODE_PROMPTS[body.mode] ? body.mode : 'to_mandarin';
    const model =
      String((body && body.model) || '').trim() || (env.SILICONFLOW_LLM_MODEL || 'Qwen/Qwen3-8B');
    const apiBase = sanitizeApiBase(
      req.headers.get('x-api-base') || env.SILICONFLOW_API_BASE || 'https://api.siliconflow.cn/v1'
    );

    const numberedInput = items
      .map((item, idx) => `[${idx + 1}] ${String(item.text || '').replace(/\s+/g, ' ').trim()}`)
      .join('\n');

    const systemPrompt =
      MODE_PROMPTS[mode] +
      '\n\n严格输出要求：\n1. 必须严格按 `[编号] 译文` 的格式逐行输出，条目数量和编号必须与输入完全一致（不要合并行、不要漏行）。\n2. 只输出带编号的结果行，不要输出任何开场白、解释或 Markdown 代码块。';

    const payload = {
      model,
      temperature: 0.2,
      enable_thinking: false,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: numberedInput },
      ],
    };

    const upstream = await fetch(`${apiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const rawBody = await upstream.text();
    let parsed = null;
    try {
      parsed = JSON.parse(rawBody);
    } catch (_) {}

    if (!upstream.ok) {
      const msg =
        (parsed && (parsed.message || (parsed.error && parsed.error.message) || parsed.detail)) ||
        rawBody.slice(0, 200) ||
        `HTTP ${upstream.status}`;
      return jsonResp(
        { success: false, detail: `开源翻译接口返回错误（HTTP ${upstream.status}）：${msg}` },
        upstream.status === 429 ? 429 : 502
      );
    }

    const content =
      parsed &&
      parsed.choices &&
      parsed.choices[0] &&
      parsed.choices[0].message &&
      parsed.choices[0].message.content;

    const results = parseNumberedOutput(content || '', items);
    return jsonResp({ success: true, mode, model, items: results });
  } catch (e) {
    return jsonResp(
      { success: false, detail: `翻译服务异常：${e && e.message ? e.message : String(e)}` },
      500
    );
  }
}
