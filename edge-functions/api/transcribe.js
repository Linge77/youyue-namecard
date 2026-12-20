/* EdgeOne Pages Edge Function: POST /api/transcribe
   转发音频分句到国内免费开源语音大模型 FunAudioLLM/SenseVoiceSmall（支持普通话+粤语）。
   采用原始 multipart/form-data 二进制透传（兼支持手动 RFC7578 封装），避免边缘运行时 FormData 二次封装异常。 */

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

function buildManualMultipart(fileBytes, filename, mimeType, modelName) {
  const boundary = '----YouyueEdgeBoundary' + Math.random().toString(36).slice(2, 12);
  const enc = new TextEncoder();
  const part1Header = enc.encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`
  );
  const part2 = enc.encode(
    `\r\n--${boundary}\r\n` +
      `Content-Disposition: form-data; name="model"\r\n\r\n` +
      `${modelName}\r\n` +
      `--${boundary}--\r\n`
  );
  const fileArr = new Uint8Array(fileBytes);
  const body = new Uint8Array(part1Header.byteLength + fileArr.byteLength + part2.byteLength);
  body.set(part1Header, 0);
  body.set(fileArr, part1Header.byteLength);
  body.set(part2, part1Header.byteLength + fileArr.byteLength);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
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
    const defaultModel = env.SILICONFLOW_ASR_MODEL || 'FunAudioLLM/SenseVoiceSmall';
    const apiBase = sanitizeApiBase(
      req.headers.get('x-api-base') || env.SILICONFLOW_API_BASE || 'https://api.siliconflow.cn/v1'
    );

    const incomingCT = req.headers.get('content-type') || '';
    const rawBuf = await req.arrayBuffer();
    if (!rawBuf || rawBuf.byteLength === 0) {
      return jsonResp({ success: false, detail: '上传的音频数据为空' }, 400);
    }

    let sendBody;
    let sendCT;
    if (incomingCT.toLowerCase().includes('multipart/form-data')) {
      // 原样透传浏览器生成的 multipart/form-data 字节流与 boundary，彻底规避边缘运行时 FormData 重序列化问题
      sendBody = rawBuf;
      sendCT = incomingCT;
    } else {
      const built = buildManualMultipart(rawBuf, 'segment.wav', incomingCT || 'audio/wav', defaultModel);
      sendBody = built.body;
      sendCT = built.contentType;
    }

    const upstream = await fetch(`${apiBase}/audio/transcriptions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': sendCT,
        Accept: 'application/json',
      },
      body: sendBody,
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
      model: defaultModel,
    });
  } catch (e) {
    return jsonResp(
      { success: false, detail: `语音识别转发异常：${e && e.message ? e.message : String(e)}` },
      500
    );
  }
}
