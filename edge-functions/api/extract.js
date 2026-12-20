/* EdgeOne Pages Edge Function: POST /api/extract
   免费国内直连无水印视频/图文解析（支持抖音、小红书，视频号返回指引）。 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, X-Api-Base',
};

const MOBILE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh-Hans;q=0.9',
};

const XHS_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Referer: 'https://www.xiaohongshu.com/',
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

function toHttps(url) {
  if (!url || typeof url !== 'string') return '';
  if (url.startsWith('//')) return 'https:' + url;
  if (url.startsWith('http://')) return 'https://' + url.slice(7);
  return url;
}

function extractUrlFromText(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>]+/i);
  if (!m) return null;
  return m[0].replace(/[，。！？、；：）》】.,!?)\]]+$/, '');
}

function unescapeHtml(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

function mergeCookies(cookieJar, headers) {
  let rawList = [];
  if (typeof headers.getSetCookie === 'function') {
    rawList = headers.getSetCookie();
  } else {
    const single = headers.get('set-cookie');
    if (single) {
      rawList = single.split(/,(?=\s*[a-zA-Z0-9_-]+=)/);
    }
  }
  for (const item of rawList) {
    const pair = String(item || '').split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (k) cookieJar.set(k, v);
    }
  }
}

function formatCookies(cookieJar) {
  const arr = [];
  for (const [k, v] of cookieJar.entries()) arr.push(`${k}=${v}`);
  return arr.join('; ');
}

function extractDouyinItemId(text) {
  const patterns = [/(?:video|note)\/(\d+)/, /modal_id=(\d+)/];
  for (const p of patterns) {
    const m = String(text || '').match(p);
    if (m) return m[1];
  }
  return null;
}

function findItemInRouterData(data) {
  const loaderData = (data && data.loaderData) || {};
  for (const val of Object.values(loaderData)) {
    if (val && typeof val === 'object') {
      const videoInfoRes =
        val.videoInfoRes || (val.page && typeof val.page === 'object' ? val.page.videoInfoRes : null);
      if (videoInfoRes && Array.isArray(videoInfoRes.item_list) && videoInfoRes.item_list.length) {
        return videoInfoRes.item_list[0];
      }
    }
  }
  return null;
}

function parseAwemeFromHtml(html) {
  let m = html.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  if (!m) m = html.match(/<script id="_ROUTER_DATA"[^>]*>(\{[\s\S]*?\})<\/script>/);
  if (m) {
    try {
      const item = findItemInRouterData(JSON.parse(m[1]));
      if (item) return item;
    } catch (_) {}
  }
  const r = html.match(/<script id="RENDER_DATA"[^>]*>([\s\S]*?)<\/script>/);
  if (r) {
    try {
      const decoded = decodeURIComponent(r[1]);
      const obj = JSON.parse(decoded);
      if (obj && obj.aweme && obj.aweme.detail) return obj.aweme.detail;
    } catch (_) {}
  }
  return null;
}

async function parseDouyin(url) {
  try {
    const cookieJar = new Map();
    let itemId = extractDouyinItemId(url);
    if (!itemId) {
      let currUrl = url;
      for (let i = 0; i < 5; i++) {
        const headers = { ...MOBILE_HEADERS };
        const ck = formatCookies(cookieJar);
        if (ck) headers.Cookie = ck;
        const res = await fetch(currUrl, { headers, redirect: 'manual' });
        mergeCookies(cookieJar, res.headers);
        const loc = res.headers.get('location');
        if (loc) {
          currUrl = new URL(loc, currUrl).href;
          itemId = extractDouyinItemId(currUrl);
          if (itemId) break;
        } else {
          itemId = extractDouyinItemId(res.url || currUrl);
          break;
        }
      }
    }

    if (!itemId) {
      return {
        success: false,
        platform: 'douyin',
        platform_name: '抖音',
        error_msg: '未能在抖音链接中识别出有效的视频/图文 ID',
      };
    }

    const shareUrl = `https://www.iesdouyin.com/share/video/${itemId}/`;
    let aweme = null;
    let lastStatus = 0;

    for (let i = 0; i < 3; i++) {
      const headers = { ...MOBILE_HEADERS, Referer: 'https://www.iesdouyin.com/' };
      const ck = formatCookies(cookieJar);
      if (ck) headers.Cookie = ck;
      const shareRes = await fetch(shareUrl, { headers, redirect: 'follow' });
      lastStatus = shareRes.status;
      mergeCookies(cookieJar, shareRes.headers);
      const html = await shareRes.text();
      aweme = parseAwemeFromHtml(html);
      if (aweme) break;
    }

    if (!aweme) {
      return {
        success: false,
        platform: 'douyin',
        platform_name: '抖音',
        error_msg: `未能解析抖音页面数据（HTTP ${lastStatus}），可能该视频已删除、设为私密或触发了平台风控`,
      };
    }

    const title = aweme.desc || '无标题视频';
    const authorInfo = aweme.author || {};
    const authorName = authorInfo.nickname || '未知创作者';
    const avatarList = (authorInfo.avatar_thumb && authorInfo.avatar_thumb.url_list) || [];
    const avatar = avatarList[0] || '';

    if (Array.isArray(aweme.images) && aweme.images.length) {
      const images = [];
      for (const img of aweme.images) {
        const list = (img && img.url_list) || [];
        if (list.length) images.push(list[list.length - 1]);
      }
      if (images.length) {
        return {
          success: true,
          platform: 'douyin',
          platform_name: '抖音',
          title,
          author: authorName,
          avatar,
          cover_url: images[0],
          images,
          is_video: false,
          tip: '此链接为抖音图文作品，已提取全部高清原图！',
        };
      }
    }

    const videoData = aweme.video || {};
    const coverList = (videoData.cover && videoData.cover.url_list) || [];
    const cover = coverList[0] || '';
    const playList = (videoData.play_addr && videoData.play_addr.url_list) || [];
    if (!playList.length) {
      return {
        success: false,
        platform: 'douyin',
        platform_name: '抖音',
        error_msg: '未能获取到视频播放流地址',
      };
    }

    let noWatermarkUrl = String(playList[0]).replace('playwm', 'play');
    try {
      const cdnRes = await fetch(noWatermarkUrl, { headers: MOBILE_HEADERS, redirect: 'manual' });
      const loc = cdnRes.headers.get('location');
      if (cdnRes.status >= 300 && cdnRes.status < 400 && loc) {
        noWatermarkUrl = new URL(loc, noWatermarkUrl).href;
      }
    } catch (_) {}

    return {
      success: true,
      platform: 'douyin',
      platform_name: '抖音',
      title,
      author: authorName,
      avatar,
      cover_url: cover,
      video_url: noWatermarkUrl,
      is_video: true,
    };
  } catch (e) {
    return {
      success: false,
      platform: 'douyin',
      platform_name: '抖音',
      error_msg: `抖音解析发生异常: ${e && e.message ? e.message : String(e)}`,
    };
  }
}

function extractMeta(html, prop) {
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let m = html.match(
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i')
  );
  if (!m) {
    m = html.match(
      new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i')
    );
  }
  return m ? unescapeHtml(m[1]) : '';
}

async function parseXhs(url) {
  try {
    const res = await fetch(url, { headers: XHS_HEADERS, redirect: 'follow' });
    const html = await res.text();
    const finalUrl = (res.url || url).toLowerCase();

    if (finalUrl.includes('captcha') || finalUrl.includes('website-login')) {
      return {
        success: false,
        platform: 'xhs',
        platform_name: '小红书',
        error_msg: `小红书触发了安全验证（HTTP ${res.status}），请稍后重试或切换网络。`,
      };
    }

    let data = null;
    const match = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
    if (match) {
      try {
        data = JSON.parse(match[1].replace(/\bundefined\b/g, 'null'));
      } catch (_) {}
    }
    if (!data) {
      const mNext = html.match(/<script id="__NEXT_DATA__" type="application\/json">(\{[\s\S]+?\})<\/script>/);
      if (mNext) {
        try {
          data = JSON.parse(mNext[1]);
        } catch (_) {}
      }
    }

    if (data && data.note) {
      const noteDict = data.note.noteDetailMap || {};
      let noteData = null;
      const keys = Object.keys(noteDict);
      if (keys.length && noteDict[keys[0]]) noteData = noteDict[keys[0]].note;
      if (!noteData && data.note.note) noteData = data.note.note;

      if (noteData) {
        const title = String(noteData.title || noteData.desc || '无标题笔记').split('\n')[0].slice(0, 60);
        const userInfo = noteData.user || {};
        const authorName = userInfo.nickname || '未知博主';
        const avatar = userInfo.avatar || '';
        const coverList = Array.isArray(noteData.imageList) ? noteData.imageList : [];
        const coverUrl = coverList.length ? coverList[0].urlDefault || coverList[0].urlOriginal || '' : '';

        const videoObj = noteData.video;
        if (videoObj && typeof videoObj === 'object') {
          const stream = (videoObj.media && videoObj.media.stream) || {};
          let videoUrl = '';
          for (const codec of ['h264', 'h265', 'av1']) {
            const list = stream[codec] || [];
            for (const s of list) {
              if (s && s.masterUrl) {
                videoUrl = s.masterUrl;
                break;
              }
            }
            if (videoUrl) break;
          }
          if (videoUrl) {
            return {
              success: true,
              platform: 'xhs',
              platform_name: '小红书',
              title,
              author: authorName,
              avatar,
              cover_url: coverUrl,
              video_url: videoUrl,
              is_video: true,
            };
          }
        }

        const images = coverList
          .map(img => (img && (img.urlOriginal || img.urlDefault)) || '')
          .filter(Boolean);
        if (images.length) {
          return {
            success: true,
            platform: 'xhs',
            platform_name: '小红书',
            title,
            author: authorName,
            avatar,
            cover_url: images[0],
            images,
            is_video: false,
            tip: '此链接为小红书图文笔记，已为您提取全部原图！',
          };
        }
      }
    }

    const ogVideo = extractMeta(html, 'og:video');
    const ogTitle = extractMeta(html, 'og:title') || '小红书视频';
    const ogImage = extractMeta(html, 'og:image');
    if (ogVideo) {
      const cleanTitle = ogTitle.replace(' - 小红书', '').replace(' - rednote', '').trim();
      return {
        success: true,
        platform: 'xhs',
        platform_name: '小红书',
        title: cleanTitle,
        author: '小红书用户',
        cover_url: ogImage,
        video_url: ogVideo,
        is_video: true,
      };
    }

    const ogImages = [];
    const imgRe = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/gi;
    let im;
    while ((im = imgRe.exec(html)) !== null) ogImages.push(unescapeHtml(im[1]));
    if (ogImages.length) {
      const cleanTitle = ogTitle.replace(' - 小红书', '').replace(' - rednote', '').trim();
      return {
        success: true,
        platform: 'xhs',
        platform_name: '小红书',
        title: cleanTitle,
        author: '小红书用户',
        cover_url: ogImages[0],
        images: ogImages,
        is_video: false,
        tip: '此链接为小红书图文笔记，已为您提取全部原图！',
      };
    }

    return {
      success: false,
      platform: 'xhs',
      platform_name: '小红书',
      error_msg: `无法解析小红书网页数据（HTTP ${res.status}），可能遇到访问频控或笔记已删除`,
    };
  } catch (e) {
    return {
      success: false,
      platform: 'xhs',
      platform_name: '小红书',
      error_msg: `小红书解析异常: ${e && e.message ? e.message : String(e)}`,
    };
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost(context) {
  try {
    const body = await context.request.json();
    const content = (body && typeof body.content === 'string' ? body.content : '').trim();
    if (!content) {
      return jsonResp({ success: false, detail: '内容不能为空，请粘贴分享链接或文案' }, 400);
    }

    if (
      content.includes('视频号') ||
      content.toLowerCase().includes('channels.weixin.qq.com') ||
      content.toLowerCase().includes('finder.video.qq.com')
    ) {
      return jsonResp({
        success: false,
        platform: 'channels',
        platform_name: '微信视频号',
        error_msg: '微信视频号不支持纯网页粘贴链接直接提取，请使用电脑版微信配合开源本地辅助工具下载。',
        tip: '点击上方「📺 视频号下载指引」查看详细下载步骤。',
      });
    }

    const url = extractUrlFromText(content);
    if (!url) {
      return jsonResp({
        success: false,
        platform: 'unknown',
        platform_name: '未知',
        error_msg: '未在您输入的内容中找到有效的网页链接（需包含 http:// 或 https://）',
      });
    }

    const lower = url.toLowerCase();
    let result;
    if (lower.includes('douyin.com') || lower.includes('iesdouyin.com')) {
      result = await parseDouyin(url);
    } else if (
      lower.includes('xiaohongshu.com') ||
      lower.includes('xhslink.com') ||
      lower.includes('rednote.com')
    ) {
      result = await parseXhs(url);
    } else {
      return jsonResp({
        success: false,
        platform: 'unknown',
        platform_name: '暂不支持的平台',
        error_msg: '当前仅支持【抖音】和【小红书】分享链接的自动去水印提取。',
      });
    }

    if (result.video_url) result.video_url = toHttps(result.video_url);
    if (result.cover_url) result.cover_url = toHttps(result.cover_url);
    if (result.avatar) result.avatar = toHttps(result.avatar);
    if (Array.isArray(result.images)) result.images = result.images.map(toHttps);

    if (result.success && result.video_url) {
      const safeTitle = String(result.title || 'video')
        .replace(/[\\/:*?"<>|]/g, '_')
        .slice(0, 30);
      const encodedUrl = encodeURIComponent(result.video_url);
      const encodedName = encodeURIComponent(`${safeTitle}.mp4`);
      result.download_url = `/api/proxy/download?url=${encodedUrl}&filename=${encodedName}&platform=${encodeURIComponent(result.platform || '')}`;
    }

    return jsonResp(result, 200);
  } catch (e) {
    return jsonResp(
      { success: false, detail: `解析服务异常：${e && e.message ? e.message : String(e)}` },
      500
    );
  }
}
