/* EdgeOne Pages Edge Function: POST /api/transcribe
   转发音频分句到国内免费开源语音大模型 FunAudioLLM/SenseVoiceSmall（支持普通话+粤语）。
   管理员在 EdgeOne 环境变量配置 SILICONFLOW_API_KEY 后，全员免 VPN、免配置、0 元使用。 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, X-Api-Base',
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

function cleanSenseVoiceText(rawText) {
  const raw = String(rawText || '');
  const langMatch = raw.match(/<\|(zh|yue|en|ja|ko|nospeech)\|>/i);
  const detectedLang = langMatch ? langMatch[1].toLowerCase() : '';
  const cleaned = raw
    .replace(/<\|[^|<>]+\|>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { text: cleaned, detectedLang };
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
          '云端尚未配置免费的硅基流动 API Key（环境变量 SILICONFLOW_API_KEY）。请管理员在 EdgeOne Pages 环境变量中配置，或在下方「开源字幕引擎设置」中填入您自己的免费 API Key。',
      },
      400
    );
  }

  try {
    const incoming = await req.formData();
    const file = incoming.get('file');
    if (!file) {
      return jsonResp({ success: false, detail: '缺少音频文件参数 file' }, 400);
    }

    const model =
      String(incoming.get('model') || '').trim() ||
      (env.SILICONFLOW_ASR_MODEL || 'FunAudioLLM/SenseVoiceSmall');
    const apiBase = sanitizeApiBase(
      req.headers.get('x-api-base') || env.SILICONFLOW_API_BASE || 'https://api.siliconflow.cn/v1'
    );

    const outForm = new FormData();
    outForm.append('file', file, file.name || 'segment.wav');
    outForm.append('model', model);

    const upstream = await fetch(`${apiBase}/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      body: outForm,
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
        { success: false, detail: `开源语音识别接口返回错误（HTTP ${upstream.status}）：${msg}` },
        upstream.status === 429 ? 429 : 502
      );
    }

    const rawText = (parsed && typeof parsed.text === 'string' ? parsed.text : rawBody) || '';
    const { text, detectedLang } = cleanSenseVoiceText(rawText);

    return jsonResp({
      success: true,
      text,
      raw_text: rawText,
      detected_lang: detectedLang,
      model,
    });
  } catch (e) {
    return jsonResp(
      { success: false, detail: `语音识别转发异常：${e && e.message ? e.message : String(e)}` },
      500
    );
  }
}
