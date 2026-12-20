/* EdgeOne Pages Edge Function: GET /api/proxy/download
   流式防盗链视频代理下载（同时支持前端字幕提取读取音频流，支持 inline=1）。 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Type, Content-Range, Accept-Ranges',
};

function isBlockedTarget(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.endsWith('.local') ||
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host)
    ) {
      return true;
    }
    return false;
  } catch (_) {
    return true;
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet(context) {
  const reqUrl = new URL(context.request.url);
  const targetUrl = reqUrl.searchParams.get('url') || '';
  const filename = reqUrl.searchParams.get('filename') || 'video.mp4';
  const platform = reqUrl.searchParams.get('platform') || '';
  const inline = reqUrl.searchParams.get('inline') === '1';

  if (!targetUrl || isBlockedTarget(targetUrl)) {
    return new Response(JSON.stringify({ detail: '无效的视频下载地址' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const lower = targetUrl.toLowerCase();
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  };
  if (
    platform === 'douyin' ||
    ['douyin', 'iesdouyin', 'snssdk', 'byte', 'zjcdn', 'amemv'].some(k => lower.includes(k))
  ) {
    headers.Referer = 'https://www.douyin.com/';
  } else if (
    platform === 'xhs' ||
    ['xhs', 'rednote', 'xiaohongshu'].some(k => lower.includes(k))
  ) {
    headers.Referer = 'https://www.xiaohongshu.com/';
  }

  const range = context.request.headers.get('range');
  if (range) headers.Range = range;

  try {
    const upstream = await fetch(targetUrl, { headers, redirect: 'follow' });
    if (upstream.status !== 200 && upstream.status !== 206) {
      return new Response(JSON.stringify({ detail: `远程视频流获取失败（HTTP ${upstream.status}）` }), {
        status: upstream.status,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    const outHeaders = new Headers(CORS_HEADERS);
    outHeaders.set('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
    if (upstream.headers.get('content-length')) {
      outHeaders.set('Content-Length', upstream.headers.get('content-length'));
    }
    if (upstream.headers.get('content-range')) {
      outHeaders.set('Content-Range', upstream.headers.get('content-range'));
    }
    if (!inline) {
      const quoted = encodeURIComponent(filename);
      outHeaders.set('Content-Disposition', `attachment; filename*=UTF-8''${quoted}`);
    }

    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  } catch (e) {
    return new Response(
      JSON.stringify({ detail: `下载代理异常：${e && e.message ? e.message : String(e)}` }),
      {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }
}
