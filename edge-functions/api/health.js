/* EdgeOne Pages Edge Function: GET /api/health */
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, X-Api-Base',
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequest(context) {
  const env = (context && context.env) || {};
  const subtitleReady = Boolean((env.SILICONFLOW_API_KEY || '').trim());
  return new Response(
    JSON.stringify({
      status: 'ok',
      service: 'Youyue EdgeOne Media & Subtitle API',
      subtitle_ready: subtitleReady,
      asr_model: env.SILICONFLOW_ASR_MODEL || 'FunAudioLLM/SenseVoiceSmall',
      llm_model: env.SILICONFLOW_LLM_MODEL || 'Qwen/Qwen3-8B',
    }),
    {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    }
  );
}
