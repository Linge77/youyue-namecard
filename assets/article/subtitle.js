/* Youyue Media Studio: Open-source Mandarin & Cantonese Subtitle Extractor & Translator
   - Audio extraction & Energy-VAD sentence segmentation run 100% locally in the browser.
   - Smart ~25s super-chunk packing cuts API calls by 4x~5x and boosts Cantonese accuracy.
   - ASR: FunAudioLLM/SenseVoiceSmall (Apache-2.0, Mandarin + Cantonese + mixed).
   - Translation/Cleanup: Qwen/Qwen3-8B (Apache-2.0, Cantonese <-> Standard Chinese / English).
   - Supports both zero-config team proxy (EdgeOne Pages / FastAPI) and direct domestic SiliconFlow free API. */

const SUB_KEY_STORAGE = 'youyue_sub_api_key';
const SUB_BASE_STORAGE = 'youyue_sub_api_base';
const SUB_ASR_MODEL_STORAGE = 'youyue_sub_asr_model';
const SUB_LLM_MODEL_STORAGE = 'youyue_sub_llm_model';

const DEFAULT_SF_BASE = 'https://api.siliconflow.cn/v1';
const DEFAULT_ASR_MODEL = 'FunAudioLLM/SenseVoiceSmall';
const DEFAULT_LLM_MODEL = 'Qwen/Qwen3-8B';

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

const el = id => document.getElementById('pa-sub-' + id);

let bound = false;
let getBackendBaseFn = () => window.location.origin;
let getParsedVideoFn = () => null;
let onSeekVideoFn = null;

let segments = [];
let nextSegId = 1;
let currentSourceName = '未命名视频';
let selectedLocalFile = null;
let busy = false;
let cancelRequested = false;
let activeAbortController = null;
let cloudSubtitleReady = null;

function readStorage(key, fallback = '') {
  try {
    const val = window.localStorage.getItem(key);
    return val && val.trim() ? val.trim() : fallback;
  } catch (_) {
    return fallback;
  }
}

function writeStorage(key, val) {
  const clean = (val || '').trim();
  try {
    if (clean) window.localStorage.setItem(key, clean);
    else window.localStorage.removeItem(key);
  } catch (_) {}
}

function getEngineConfig() {
  return {
    apiKey: readStorage(SUB_KEY_STORAGE, ''),
    apiBase: readStorage(SUB_BASE_STORAGE, DEFAULT_SF_BASE).replace(/\/+$/, ''),
    asrModel: readStorage(SUB_ASR_MODEL_STORAGE, DEFAULT_ASR_MODEL),
    llmModel: readStorage(SUB_LLM_MODEL_STORAGE, DEFAULT_LLM_MODEL),
  };
}

function showStatus(msg, type = 'info') {
  const box = el('status');
  if (!box) return;
  box.hidden = false;
  box.className = 'pa-video-alert' + (type === 'error' ? ' is-error' : type === 'success' ? ' is-success' : '');
  box.textContent = msg;
}

function setProgress(pct, label) {
  const wrap = el('progress-wrap');
  const bar = el('progress');
  const text = el('progress-text');
  if (!wrap || !bar || !text) return;
  if (pct === null || pct === undefined) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  bar.value = Math.max(0, Math.min(100, Math.round(pct)));
  text.textContent = label || `${Math.round(pct)}%`;
}

function setBusy(nextBusy) {
  busy = nextBusy;
  const ids = ['start-parsed', 'start-file', 'translate-btn', 'export-srt', 'export-vtt', 'export-txt', 'copy-all', 'clear-list'];
  ids.forEach(id => {
    const node = el(id);
    if (node) node.disabled = nextBusy;
  });
  const cancelBtn = el('cancel');
  if (cancelBtn) cancelBtn.hidden = !nextBusy;
  if (!nextBusy) updateActionStates();
}

function updateActionStates() {
  const hasSegs = segments.length > 0;
  const hasParsed = Boolean(getParsedVideoFn && getParsedVideoFn());
  const startParsedBtn = el('start-parsed');
  if (startParsedBtn) startParsedBtn.disabled = busy || !hasParsed;
  const startFileBtn = el('start-file');
  if (startFileBtn) startFileBtn.disabled = busy || !selectedLocalFile;
  ['translate-btn', 'export-srt', 'export-vtt', 'export-txt', 'copy-all', 'clear-list'].forEach(id => {
    const node = el(id);
    if (node) node.disabled = busy || !hasSegs;
  });
  const countEl = el('count');
  if (countEl) {
    const hasTrans = segments.some(s => (s.translated || '').trim());
    countEl.textContent = hasSegs
      ? `共 ${segments.length} 条字幕${hasTrans ? ' · 已含译文' : ''}`
      : '等待提取';
  }
}

export function pad2(n) {
  return String(Math.floor(Math.max(0, n))).padStart(2, '0');
}

export function pad3(n) {
  return String(Math.floor(Math.max(0, n))).padStart(3, '0');
}

export function formatSrtTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const hours = Math.floor(total / 3600000);
  const mins = Math.floor((total % 3600000) / 60000);
  const secs = Math.floor((total % 60000) / 1000);
  const millis = total % 1000;
  return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)},${pad3(millis)}`;
}

export function formatVttTime(ms) {
  return formatSrtTime(ms).replace(',', '.');
}

export function formatShortTime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${pad2(mins)}:${pad2(secs)}`;
}

export function cleanSenseVoiceText(rawText) {
  const raw = String(rawText || '');
  const langMatch = raw.match(/<\|(zh|yue|en|ja|ko|nospeech)\|>/i);
  const detectedLang = langMatch ? langMatch[1].toLowerCase() : '';
  const text = raw.replace(/<\|[^|<>]+\|>/g, '').replace(/\s+/g, ' ').trim();
  return { text, detectedLang };
}

export function parseNumberedTranslation(content, items) {
  const cleaned = String(content || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  const map = new Map();
  for (const line of cleaned.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:\[(\d+)\]\s*[|.:：、\-)]*\s*|(\d+)\s*[|.:：、\-)]\s*)(.*)$/);
    if (m) map.set(Number(m[1] || m[2]), m[3].trim());
  }
  return items.map((item, idx) => ({
    id: item.id,
    translated: map.has(idx + 1) ? map.get(idx + 1) : item.text,
  }));
}

/* 将 16 kHz 单声道 Float32Array 按静音能量智能检出人声区间（兼顾轻声与带背景音视频） */
export function segmentAudioBySilence(samples, sampleRate = 16000) {
  const totalMs = Math.round((samples.length / sampleRate) * 1000);
  if (!samples || samples.length < sampleRate * 0.25) {
    return totalMs > 0 ? [{ startSample: 0, endSample: samples.length, startMs: 0, endMs: totalMs }] : [];
  }

  const frameSize = Math.floor(sampleRate * 0.03); // 30ms 窗口
  const frameCount = Math.floor(samples.length / frameSize);
  const rms = new Float32Array(frameCount);
  const sorted = [];

  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    const base = i * frameSize;
    for (let j = 0; j < frameSize; j++) {
      const v = samples[base + j];
      sum += v * v;
    }
    const r = Math.sqrt(sum / frameSize);
    rms[i] = r;
    sorted.push(r);
  }

  sorted.sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.15)] || 0.002;
  const peak = sorted[Math.floor(sorted.length * 0.96)] || 0.03;
  // 降低底噪门槛至 0.003，防止轻声粤语被误判为静音
  const threshold = Math.min(Math.max(noiseFloor * 2.2, 0.003, peak * 0.06), 0.045);

  const minSilenceFrames = Math.ceil(0.45 / 0.03); // >= 450ms 静音视为停顿
  const minSpeechFrames = Math.ceil(0.24 / 0.03);
  const padFrames = Math.ceil(0.16 / 0.03);
  const maxFrames = Math.ceil(26.0 / 0.03);        // 单块最长 26 秒（适合 SenseVoice 上下文）
  const minSplitFrames = Math.ceil(12.0 / 0.03);

  const rawRanges = [];
  let inSpeech = false;
  let speechStart = 0;
  let silenceRun = 0;

  for (let i = 0; i < frameCount; i++) {
    if (rms[i] >= threshold) {
      if (!inSpeech) {
        inSpeech = true;
        speechStart = i;
      }
      silenceRun = 0;
    } else if (inSpeech) {
      silenceRun++;
      if (silenceRun >= minSilenceFrames) {
        const speechEnd = i - silenceRun + 1;
        if (speechEnd - speechStart >= minSpeechFrames) {
          rawRanges.push([speechStart, speechEnd]);
        }
        inSpeech = false;
        silenceRun = 0;
      }
    }
  }
  if (inSpeech && frameCount - speechStart >= minSpeechFrames) {
    rawRanges.push([speechStart, frameCount]);
  }

  // 若整段音频背景音过强或音量极低导致未检出停顿，按 24 秒均匀分段兜底
  if (!rawRanges.length) {
    const step = Math.floor(sampleRate * 24);
    const fallback = [];
    for (let s = 0; s < samples.length; s += step) {
      const e = Math.min(samples.length, s + step);
      fallback.push({
        startSample: s,
        endSample: e,
        startMs: Math.round((s / sampleRate) * 1000),
        endMs: Math.round((e / sampleRate) * 1000),
      });
    }
    return fallback;
  }

  // 对超过 26 秒的连续无停顿片段，在 12s ~ 26s 间找能量谷底切分
  const splitRanges = [];
  for (const [s, e] of rawRanges) {
    let cur = s;
    while (e - cur > maxFrames) {
      const searchStart = cur + minSplitFrames;
      const searchEnd = Math.min(e - minSpeechFrames, cur + maxFrames);
      let bestIdx = searchEnd;
      let bestEnergy = Infinity;
      for (let k = searchStart; k <= searchEnd; k++) {
        const avg = (rms[k - 1] + rms[k] + (rms[k + 1] || rms[k])) / 3;
        if (avg < bestEnergy) {
          bestEnergy = avg;
          bestIdx = k;
        }
      }
      splitRanges.push([cur, bestIdx]);
      cur = bestIdx;
    }
    if (e - cur >= minSpeechFrames) splitRanges.push([cur, e]);
  }

  // 加首尾留白并避免相邻重叠
  const finalSegments = [];
  for (let i = 0; i < splitRanges.length; i++) {
    let fStart = Math.max(0, splitRanges[i][0] - padFrames);
    let fEnd = Math.min(frameCount, splitRanges[i][1] + padFrames);
    if (finalSegments.length > 0) {
      const prev = finalSegments[finalSegments.length - 1];
      const prevEndFrame = Math.round(prev.endSample / frameSize);
      if (fStart < prevEndFrame) {
        const mid = Math.floor((prevEndFrame + fStart) / 2);
        prev.endSample = mid * frameSize;
        prev.endMs = Math.round((prev.endSample / sampleRate) * 1000);
        fStart = mid;
      }
    }
    const startSample = fStart * frameSize;
    const endSample = Math.min(samples.length, fEnd * frameSize);
    if (endSample - startSample < sampleRate * 0.2) continue;
    finalSegments.push({
      startSample,
      endSample,
      startMs: Math.round((startSample / sampleRate) * 1000),
      endMs: Math.round((endSample / sampleRate) * 1000),
    });
  }

  return finalSegments;
}

/* 将相邻的短 VAD 人声区间打包成 22~28 秒的识别大块：
   - 大幅减少 API 请求次数（1 分钟视频仅需 2~3 次，提速 4~5 倍且不触发 429 限流）
   - 更长上下文显著提升粤语识别准确率
   - 保留块内原始 subRanges，用于将标点拆出的短字幕精准贴合到真实说话时间段 */
export function packSegmentsForAsr(vadSegments, maxChunkMs = 26000, maxGapMs = 3500) {
  if (!vadSegments || !vadSegments.length) return [];
  const chunks = [];
  let current = null;

  for (const seg of vadSegments) {
    if (!current) {
      current = {
        startSample: seg.startSample,
        endSample: seg.endSample,
        startMs: seg.startMs,
        endMs: seg.endMs,
        subRanges: [{ startMs: seg.startMs, endMs: seg.endMs }],
      };
      continue;
    }

    const gap = seg.startMs - current.endMs;
    const newSpan = seg.endMs - current.startMs;
    if (gap <= maxGapMs && newSpan <= maxChunkMs) {
      current.endSample = seg.endSample;
      current.endMs = seg.endMs;
      current.subRanges.push({ startMs: seg.startMs, endMs: seg.endMs });
    } else {
      chunks.push(current);
      current = {
        startSample: seg.startSample,
        endSample: seg.endSample,
        startMs: seg.startMs,
        endMs: seg.endMs,
        subRanges: [{ startMs: seg.startMs, endMs: seg.endMs }],
      };
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/* 将连续活跃说话时间偏移（speechOffsetMs）映射回真实视频时间戳（跳过块内静音间隙） */
function mapSpeechOffsetToRealMs(speechOffsetMs, subRanges, fallbackStartMs, fallbackEndMs) {
  if (!subRanges || !subRanges.length) {
    return Math.min(fallbackEndMs, Math.max(fallbackStartMs, fallbackStartMs + speechOffsetMs));
  }
  let acc = 0;
  for (let i = 0; i < subRanges.length; i++) {
    const r = subRanges[i];
    const dur = Math.max(1, r.endMs - r.startMs);
    if (speechOffsetMs <= acc + dur || i === subRanges.length - 1) {
      const inside = Math.max(0, Math.min(dur, speechOffsetMs - acc));
      return Math.round(r.startMs + inside);
    }
    acc += dur;
  }
  return fallbackEndMs;
}

/* 将识别出的长句按中英文标点拆分成适合短视频展示的短字幕条，并贴合真实人声区间 */
export function splitLongCaption(text, startMs, endMs, maxChars = 22, subRanges = null) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [{ startMs, endMs, text: clean }];

  const rawParts = clean
    .split(/(?<=[。！？!?;；，,])/)
    .map(p => p.trim())
    .filter(Boolean);

  let grouped = [];
  if (rawParts.length <= 1) {
    // 若模型未输出标点且文字很长，按字数均匀切分
    for (let i = 0; i < clean.length; i += maxChars) {
      grouped.push(clean.slice(i, i + maxChars));
    }
  } else {
    let buf = '';
    for (const part of rawParts) {
      if (buf && buf.length + part.length > maxChars) {
        grouped.push(buf);
        buf = part;
      } else {
        buf += part;
      }
    }
    if (buf) grouped.push(buf);
  }

  if (grouped.length <= 1) return [{ startMs, endMs, text: clean }];

  const validSub = Array.isArray(subRanges) && subRanges.length
    ? subRanges
    : [{ startMs, endMs }];
  const totalSpeechMs = Math.max(
    200,
    validSub.reduce((acc, r) => acc + Math.max(1, r.endMs - r.startMs), 0)
  );
  const totalWeight = grouped.reduce((acc, s) => acc + Math.max(1, s.length), 0);

  let speechCursor = 0;
  return grouped.map((line, idx) => {
    const share = idx === grouped.length - 1
      ? totalSpeechMs - speechCursor
      : (Math.max(1, line.length) / totalWeight) * totalSpeechMs;
    const sOff = speechCursor;
    const eOff = idx === grouped.length - 1 ? totalSpeechMs : Math.min(totalSpeechMs, speechCursor + share);
    speechCursor = eOff;

    const sMs = mapSpeechOffsetToRealMs(sOff, validSub, startMs, endMs);
    const eMs = Math.max(sMs + 220, mapSpeechOffsetToRealMs(eOff, validSub, startMs, endMs));
    return {
      startMs: sMs,
      endMs: Math.min(endMs, eMs),
      text: line.replace(/[，,]$/, ''),
    };
  });
}

/* 将 16 kHz 单声道 Float32Array 切片编码为标准 16-bit PCM WAV Blob */
export function encodeWav16k(samples, startSample, endSample, sampleRate = 16000) {
  const length = Math.max(0, endSample - startSample);
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);

  function writeStr(offset, str) {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  }

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, length * 2, true);

  let offset = 44;
  for (let i = startSample; i < endSample; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] || 0));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

async function decodeTo16kMono(arrayBuffer) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error('当前浏览器不支持 Web Audio 音频解码，请使用最新版 Chrome / Edge / Safari。');

  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
  } finally {
    try { await ctx.close(); } catch (_) {}
  }

  const targetRate = 16000;
  const targetLen = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (OfflineCtx) {
    const offline = new OfflineCtx(1, targetLen, targetRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  }

  const ch0 = decoded.getChannelData(0);
  const ratio = decoded.sampleRate / targetRate;
  const out = new Float32Array(targetLen);
  for (let i = 0; i < targetLen; i++) {
    const pos = Math.min(ch0.length - 1, Math.floor(i * ratio));
    out[i] = ch0[pos];
  }
  return out;
}

async function fetchWithProgress(url, fetchOpts, onProgress) {
  const resp = await fetch(url, fetchOpts);
  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }

  const total = Number(resp.headers.get('Content-Length')) || 0;
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    let lastReport = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        chunks.push(value);
        received += value.byteLength;
        const now = performance.now();
        if (onProgress && (now - lastReport > 180 || (total && received >= total))) {
          lastReport = now;
          onProgress(received, total);
        }
      }
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return merged.buffer;
  }

  return await resp.arrayBuffer();
}

async function transcribeWavClip(wavBlob, clipIndex, parentSignal) {
  const cfg = getEngineConfig();
  const form = new FormData();
  form.append('file', wavBlob, `seg_${clipIndex}.wav`);
  form.append('model', cfg.asrModel || DEFAULT_ASR_MODEL);

  let url;
  const headers = { Accept: 'application/json' };
  if (cfg.apiKey) {
    url = `${cfg.apiBase || DEFAULT_SF_BASE}/audio/transcriptions`;
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  } else {
    const backendBase = getBackendBaseFn();
    url = `${backendBase}/api/transcribe`;
  }

  let lastError = null;
  const backoff429 = [3000, 6000, 10000];
  for (let attempt = 0; attempt < 3; attempt++) {
    if (cancelRequested) throw new Error('已取消识别');
    const reqCtrl = new AbortController();
    const onParentAbort = () => reqCtrl.abort();
    if (parentSignal) {
      if (parentSignal.aborted) throw new Error('已取消识别');
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => reqCtrl.abort(), 45000);

    try {
      const resp = await fetch(url, { method: 'POST', headers, body: form, signal: reqCtrl.signal });
      const raw = await resp.text();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch (_) {}

      if (resp.status === 429 && attempt < 2) {
        const waitMs = backoff429[attempt] || 5000;
        showStatus(`免费开源接口触发短时限流，${Math.round(waitMs / 1000)} 秒后自动续传第 ${clipIndex} 段…`, 'info');
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }

      if (!resp.ok) {
        if (parsed && parsed.code === 'NO_API_KEY') {
          const settings = el('settings');
          if (settings) settings.open = true;
          throw new Error(parsed.detail);
        }
        const detail =
          (parsed && (parsed.detail || parsed.message || (parsed.error && parsed.error.message))) ||
          raw.slice(0, 180) ||
          `HTTP ${resp.status}`;
        throw new Error(detail);
      }

      const rawText = (parsed && typeof parsed.text === 'string') ? parsed.text : raw;
      return cleanSenseVoiceText(rawText);
    } catch (err) {
      if (cancelRequested || (parentSignal && parentSignal.aborted)) throw new Error('已取消识别');
      lastError = err.name === 'AbortError' ? new Error('单段识别请求超时（45秒）') : err;
      if (attempt < 2 && !String(lastError.message || '').includes('SILICONFLOW_API_KEY')) {
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
  throw lastError || new Error('语音识别失败');
}

async function runTranslationBatch(items, mode, signal) {
  const cfg = getEngineConfig();

  if (cfg.apiKey) {
    const numbered = items
      .map((item, idx) => `[${idx + 1}] ${String(item.text || '').replace(/\s+/g, ' ').trim()}`)
      .join('\n');
    const systemPrompt =
      (MODE_PROMPTS[mode] || MODE_PROMPTS.to_mandarin) +
      '\n\n严格输出要求：\n1. 必须严格按 `[编号] 译文` 的格式逐行输出，条目数量和编号必须与输入完全一致（不要合并行、不要漏行）。\n2. 只输出带编号的结果行，不要输出任何开场白、解释或 Markdown 代码块。';

    const resp = await fetch(`${cfg.apiBase || DEFAULT_SF_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.llmModel || DEFAULT_LLM_MODEL,
        temperature: 0.2,
        enable_thinking: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: numbered },
        ],
      }),
      signal,
    });
    const raw = await resp.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch (_) {}
    if (!resp.ok) {
      const detail =
        (parsed && (parsed.detail || parsed.message || (parsed.error && parsed.error.message))) ||
        raw.slice(0, 180) ||
        `HTTP ${resp.status}`;
      throw new Error(`开源翻译接口错误（HTTP ${resp.status}）：${detail}`);
    }
    const content =
      parsed && parsed.choices && parsed.choices[0] && parsed.choices[0].message && parsed.choices[0].message.content;
    return parseNumberedTranslation(content || '', items);
  }

  const backendBase = getBackendBaseFn();
  const resp = await fetch(`${backendBase}/api/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items, mode, model: cfg.llmModel || DEFAULT_LLM_MODEL }),
    signal,
  });
  const raw = await resp.text();
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (_) {}
  if (!resp.ok || !parsed || !parsed.success) {
    if (parsed && parsed.code === 'NO_API_KEY') {
      const settings = el('settings');
      if (settings) settings.open = true;
    }
    const detail = (parsed && (parsed.detail || parsed.message)) || raw.slice(0, 180) || `HTTP ${resp.status}`;
    throw new Error(detail);
  }
  return parsed.items || [];
}

function renderSubtitleList() {
  const list = el('list');
  const empty = el('empty');
  if (!list || !empty) return;

  if (!segments.length) {
    list.hidden = true;
    list.innerHTML = '';
    empty.hidden = false;
    updateActionStates();
    return;
  }

  empty.hidden = true;
  list.hidden = false;
  list.innerHTML = '';

  const hasAnyTranslation = segments.some(s => (s.translated || '').trim().length > 0);
  const frag = document.createDocumentFragment();

  segments.forEach((seg, idx) => {
    const row = document.createElement('div');
    row.className = 'pa-sub-row';
    row.dataset.id = String(seg.id);

    const meta = document.createElement('div');
    meta.className = 'pa-sub-row-meta';

    const num = document.createElement('span');
    num.className = 'pa-sub-idx';
    num.textContent = String(idx + 1).padStart(2, '0');

    const timeBtn = document.createElement('button');
    timeBtn.type = 'button';
    timeBtn.className = 'pa-sub-time';
    timeBtn.title = '点击跳转到视频对应时间';
    timeBtn.textContent = `${formatShortTime(seg.startMs)} → ${formatShortTime(seg.endMs)}`;
    timeBtn.addEventListener('click', () => {
      if (typeof onSeekVideoFn === 'function') onSeekVideoFn(seg.startMs / 1000);
    });

    if (seg.lang) {
      const badge = document.createElement('span');
      badge.className = 'pa-sub-lang-tag';
      badge.textContent = seg.lang === 'yue' ? '粤语' : seg.lang === 'zh' ? '中文' : seg.lang.toUpperCase();
      meta.append(num, timeBtn, badge);
    } else {
      meta.append(num, timeBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'pa-sub-del';
    delBtn.setAttribute('aria-label', '删除此条字幕');
    delBtn.title = '删除此条字幕';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', () => {
      segments = segments.filter(s => s.id !== seg.id);
      renderSubtitleList();
    });
    meta.appendChild(delBtn);

    const inputsWrap = document.createElement('div');
    inputsWrap.className = 'pa-sub-inputs';

    const origInput = document.createElement('input');
    origInput.type = 'text';
    origInput.className = 'pa-sub-input';
    origInput.value = seg.text;
    origInput.setAttribute('aria-label', `第 ${idx + 1} 条原文字幕`);
    origInput.addEventListener('input', e => {
      seg.text = e.target.value;
    });
    inputsWrap.appendChild(origInput);

    if (hasAnyTranslation) {
      const transInput = document.createElement('input');
      transInput.type = 'text';
      transInput.className = 'pa-sub-input is-translated';
      transInput.value = seg.translated || '';
      transInput.placeholder = '译文 / 整理后字幕…';
      transInput.setAttribute('aria-label', `第 ${idx + 1} 条译文字幕`);
      transInput.addEventListener('input', e => {
        seg.translated = e.target.value;
      });
      inputsWrap.appendChild(transInput);
    }

    row.append(meta, inputsWrap);
    frag.appendChild(row);
  });

  list.appendChild(frag);
  updateActionStates();
}

export function buildExportContent(segs, format, trackMode) {
  const lines = [];
  segs.forEach((seg, idx) => {
    const orig = (seg.text || '').trim();
    const trans = (seg.translated || '').trim();
    let body = orig;
    if (trackMode === 'translated') {
      body = trans || orig;
    } else if (trackMode === 'bilingual' && trans && trans !== orig) {
      body = `${orig}\n${trans}`;
    }
    if (!body) return;

    if (format === 'srt') {
      lines.push(`${idx + 1}\n${formatSrtTime(seg.startMs)} --> ${formatSrtTime(seg.endMs)}\n${body}\n`);
    } else if (format === 'vtt') {
      lines.push(`${formatVttTime(seg.startMs)} --> ${formatVttTime(seg.endMs)}\n${body}\n`);
    } else {
      lines.push(body);
    }
  });

  if (format === 'vtt') {
    return 'WEBVTT\n\n' + lines.join('\n');
  }
  return lines.join('\n');
}

function downloadTextFile(content, ext, mime) {
  const safeBase = String(currentSourceName || '字幕')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 32);
  const trackMode = (el('export-track') && el('export-track').value) || 'auto';
  const suffix = trackMode === 'bilingual' ? '_双语' : trackMode === 'translated' ? '_译文' : '';
  const filename = `${safeBase}${suffix}.${ext}`;
  const blob = new Blob(['\uFEFF' + content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function getEffectiveTrackMode() {
  const select = el('export-track');
  const val = select ? select.value : 'auto';
  const hasTrans = segments.some(s => (s.translated || '').trim());
  if (val === 'auto') return hasTrans ? 'translated' : 'original';
  return val;
}

async function processAudioBuffer(arrayBuffer, sourceLabel, existingController = null) {
  cancelRequested = false;
  activeAbortController = existingController || new AbortController();
  const signal = activeAbortController.signal;

  setBusy(true);
  segments = [];
  currentSourceName = sourceLabel || '视频字幕';
  renderSubtitleList();

  try {
    setProgress(24, '正在浏览器本地提取音轨并重采样为 16kHz…');
    showStatus(`正在提取「${currentSourceName}」音轨（纯本机解码，无需上传原视频）…`, 'info');
    const pcm16k = await decodeTo16kMono(arrayBuffer);
    if (cancelRequested) throw new Error('已取消识别');

    const durationSec = (pcm16k.length / 16000).toFixed(1);
    setProgress(32, `正在智能静音分句并合并识别块（总长 ${durationSec} 秒）…`);
    const vadSlices = segmentAudioBySilence(pcm16k, 16000);
    const asrChunks = packSegmentsForAsr(vadSlices, 26000, 3500);
    if (!asrChunks.length) {
      throw new Error('未检测到有效人声，请确认视频包含清晰语音。');
    }

    showStatus(
      `音轨提取完成（${durationSec} 秒，打包为 ${asrChunks.length} 个识别块，约需 ${Math.max(6, Math.ceil(asrChunks.length / 2) * 6)} 秒），正在识别中文与粤语…`,
      'info'
    );

    const resultsByIdx = new Array(asrChunks.length);
    let completed = 0;
    let nextIdx = 0;
    const concurrency = 2;

    async function workerLoop() {
      while (nextIdx < asrChunks.length && !cancelRequested) {
        const myIdx = nextIdx++;
        const chunk = asrChunks[myIdx];
        const wav = encodeWav16k(pcm16k, chunk.startSample, chunk.endSample, 16000);
        const res = await transcribeWavClip(wav, myIdx + 1, signal);
        resultsByIdx[myIdx] = { chunk, text: res.text, lang: res.detectedLang };
        completed++;

        const rebuilt = [];
        for (let k = 0; k < resultsByIdx.length; k++) {
          const item = resultsByIdx[k];
          if (!item || !item.text) continue;
          const subLines = splitLongCaption(
            item.text,
            item.chunk.startMs,
            item.chunk.endMs,
            22,
            item.chunk.subRanges
          );
          for (const sl of subLines) {
            rebuilt.push({
              id: nextSegId++,
              startMs: sl.startMs,
              endMs: sl.endMs,
              text: sl.text,
              translated: '',
              lang: item.lang,
            });
          }
        }
        segments = rebuilt;
        renderSubtitleList();

        const pct = 34 + (completed / asrChunks.length) * 58;
        setProgress(pct, `正在识别中文/粤语字幕（已完成 ${completed}/${asrChunks.length} 块）…`);
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, asrChunks.length) }, () => workerLoop()));
    if (cancelRequested) throw new Error('已取消识别，已识别的字幕已保留。');

    if (!segments.length) {
      showStatus('识别完成，但未检测到清晰口播文字（可能是纯音乐或背景噪音）。', 'error');
      setProgress(null);
      return;
    }

    const autoMode = el('auto-mode') ? el('auto-mode').value : 'none';
    if (autoMode && autoMode !== 'none') {
      setProgress(94, '正在调用开源 Qwen3-8B 整理/翻译字幕…');
      await handleTranslate(autoMode, true);
    } else {
      setProgress(100, '字幕提取完成！');
      showStatus(
        `提取成功！共识别 ${segments.length} 条字幕（可直接在下方点击修改错字、一键粤语转书面中文，或导出 SRT 给剪映使用）。`,
        'success'
      );
      setTimeout(() => setProgress(null), 1500);
    }
  } catch (err) {
    setProgress(null);
    const msg = err && err.message ? err.message : String(err);
    showStatus(`字幕提取未完成：${msg}`, 'error');
  } finally {
    activeAbortController = null;
    setBusy(false);
  }
}

async function handleExtractFromParsed() {
  const parsed = getParsedVideoFn && getParsedVideoFn();
  if (!parsed || !parsed.videoUrl) {
    showStatus('请先在上方粘贴抖音或小红书视频链接并点击「一键解析提取」。', 'error');
    return;
  }

  cancelRequested = false;
  activeAbortController = new AbortController();
  const signal = activeAbortController.signal;

  setBusy(true);
  setProgress(3, '正在连接视频流…');
  showStatus('正在拉取上方已解析的视频（先尝试国内直连，不支持跨域时自动走代理并显示实时进度）…', 'info');

  try {
    let buf = null;

    // 1. 先尝试国内视频 CDN 直连（若视频源支持 CORS，速度比代理快 10~20 倍！）
    try {
      const probeCtrl = new AbortController();
      const onParent = () => probeCtrl.abort();
      signal.addEventListener('abort', onParent, { once: true });
      const probeTimer = setTimeout(() => probeCtrl.abort(), 5000);
      try {
        const probeResp = await fetch(parsed.videoUrl, {
          mode: 'cors',
          referrerPolicy: 'no-referrer',
          signal: probeCtrl.signal,
        });
        clearTimeout(probeTimer);
        if (probeResp.ok) {
          const total = Number(probeResp.headers.get('Content-Length')) || 0;
          if (probeResp.body && typeof probeResp.body.getReader === 'function') {
            const reader = probeResp.body.getReader();
            const chunks = [];
            let received = 0;
            let lastReport = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength) {
                chunks.push(value);
                received += value.byteLength;
                const now = performance.now();
                if (now - lastReport > 180) {
                  lastReport = now;
                  const mb = (received / 1048576).toFixed(1);
                  const totalMb = total ? `/${(total / 1048576).toFixed(1)}` : '';
                  const pct = total ? 4 + (received / total) * 18 : 12;
                  setProgress(pct, `直连拉取视频中（${mb}${totalMb} MB）…`);
                }
              }
            }
            const merged = new Uint8Array(received);
            let off = 0;
            for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
            buf = merged.buffer;
          } else {
            buf = await probeResp.arrayBuffer();
          }
        }
      } finally {
        clearTimeout(probeTimer);
        signal.removeEventListener('abort', onParent);
      }
    } catch (_) {
      buf = null;
    }

    if (cancelRequested) throw new Error('已取消识别');

    // 2. 直连受防盗链/CORS 限制时，走 EdgeOne 流式代理并实时展示已下载 MB 进度
    if (!buf || buf.byteLength < 1024) {
      const apiBase = getBackendBaseFn();
      const proxyUrl = parsed.downloadUrl
        ? `${apiBase}${parsed.downloadUrl}${parsed.downloadUrl.includes('?') ? '&' : '?'}inline=1`
        : '';
      if (!proxyUrl) {
        throw new Error('缺少视频代理地址，请先下载 MP4 后拖入下方「上传本地视频」提取字幕。');
      }
      showStatus('正在通过云端防盗链代理拉取视频（较大视频约需 15~60 秒；如本地已有 MP4，直接拖入下方「方式二」可跳过下载秒提取）…', 'info');
      buf = await fetchWithProgress(proxyUrl, { signal }, (received, total) => {
        const mb = (received / 1048576).toFixed(1);
        const totalMb = total ? ` / ${(total / 1048576).toFixed(1)} MB` : ' MB';
        const pct = total ? 4 + (received / total) * 18 : 12;
        setProgress(pct, `正在拉取视频流（${mb}${totalMb}）…`);
      });
    }

    if (!buf || buf.byteLength < 1024) {
      throw new Error('读取到的视频内容为空，请先点击上方「下载无水印视频」保存后，直接拖入下方「方式二」提取字幕。');
    }
    await processAudioBuffer(buf, parsed.title || '解析视频', activeAbortController);
  } catch (err) {
    setProgress(null);
    activeAbortController = null;
    setBusy(false);
    const msg = cancelRequested ? '已取消读取视频流。' : (err && err.message ? err.message : String(err));
    showStatus(`读取解析视频失败：${msg}`, 'error');
  }
}

async function handleExtractFromFile(file) {
  if (!file) {
    showStatus('请先选择或拖入一个视频或音频文件（MP4 / MOV / MP3 / M4A / WAV）。', 'error');
    return;
  }
  if (file.size > 300 * 1024 * 1024) {
    showStatus('文件超过 300 MB，建议先用剪映导出音频（MP3/M4A）后再上传识别。', 'error');
    return;
  }
  setBusy(true);
  setProgress(8, '正在读取本地文件…');
  try {
    const buf = await file.arrayBuffer();
    const baseName = file.name.replace(/\.[^.]+$/, '') || '本地视频';
    await processAudioBuffer(buf, baseName);
  } catch (err) {
    setProgress(null);
    setBusy(false);
    showStatus(`读取本地文件失败：${err && err.message ? err.message : String(err)}`, 'error');
  }
}

async function handleTranslate(forcedMode, keepBusyFlow = false) {
  if (!segments.length) {
    showStatus('请先识别出字幕后再进行整理或翻译。', 'error');
    return;
  }
  const mode = forcedMode || (el('translate-mode') && el('translate-mode').value) || 'to_mandarin';
  if (!keepBusyFlow) {
    cancelRequested = false;
    activeAbortController = new AbortController();
    setBusy(true);
  }

  const signal = activeAbortController ? activeAbortController.signal : undefined;
  const batchSize = 25;
  const totalBatches = Math.ceil(segments.length / batchSize);

  try {
    showStatus(`正在使用开源 Qwen3-8B 整理/翻译 ${segments.length} 条字幕…`, 'info');
    for (let b = 0; b < totalBatches; b++) {
      if (cancelRequested) throw new Error('已取消翻译');
      const slice = segments.slice(b * batchSize, (b + 1) * batchSize);
      const batchItems = slice.map(s => ({ id: s.id, text: s.text }));
      setProgress(Math.round(((b + 0.5) / totalBatches) * 100), `正在整理/翻译（第 ${b + 1}/${totalBatches} 批）…`);
      const translatedList = await runTranslationBatch(batchItems, mode, signal);
      const map = new Map(translatedList.map(r => [r.id, r.translated]));
      slice.forEach(s => {
        if (map.has(s.id)) s.translated = map.get(s.id);
      });
      renderSubtitleList();
    }

    setProgress(100, '整理与翻译完成！');
    showStatus('字幕整理/翻译完成！可在下方逐条微调，或选择「译文 / 双语」导出 SRT 文件。', 'success');
    setTimeout(() => setProgress(null), 1500);
  } catch (err) {
    setProgress(null);
    showStatus(`整理/翻译失败：${err && err.message ? err.message : String(err)}`, 'error');
  } finally {
    if (!keepBusyFlow) {
      activeAbortController = null;
      setBusy(false);
    }
  }
}

export async function refreshCloudSubtitleStatus() {
  const badge = el('engine-badge');
  const cfg = getEngineConfig();
  if (cfg.apiKey) {
    if (badge) {
      badge.textContent = '开源直连就绪 · SenseVoiceSmall';
      badge.className = 'pa-video-badge is-ready';
    }
    return;
  }

  try {
    const base = getBackendBaseFn();
    const res = await fetch(`${base}/api/health`);
    if (res.ok) {
      const data = await res.json();
      cloudSubtitleReady = Boolean(data && data.subtitle_ready);
      if (badge) {
        badge.textContent = cloudSubtitleReady
          ? '团队云端免费开源引擎就绪'
          : '待填入免费硅基流动 Key';
        badge.className = 'pa-video-badge' + (cloudSubtitleReady ? ' is-ready' : '');
      }
      return;
    }
  } catch (_) {}

  cloudSubtitleReady = false;
  if (badge) {
    badge.textContent = '支持免费开源 SenseVoiceSmall';
    badge.className = 'pa-video-badge';
  }
}

export function notifyParsedVideoChanged() {
  const parsed = getParsedVideoFn && getParsedVideoFn();
  const hint = el('parsed-hint');
  if (hint) {
    hint.textContent = parsed && parsed.videoUrl
      ? `已就绪：「${(parsed.title || '无标题视频').slice(0, 26)}」`
      : '请先在上方解析视频，或直接下方拖入本地视频/音频';
  }
  updateActionStates();
}

export function triggerFromParsedVideo() {
  const section = el('panel');
  if (section && typeof section.scrollIntoView === 'function') {
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  handleExtractFromParsed();
}

export function initSubtitleModule({ getBackendBase, getParsedVideo, onSeekVideo }) {
  getBackendBaseFn = getBackendBase || getBackendBaseFn;
  getParsedVideoFn = getParsedVideo || getParsedVideoFn;
  onSeekVideoFn = onSeekVideo || null;

  if (bound) {
    notifyParsedVideoChanged();
    refreshCloudSubtitleStatus();
    return;
  }
  bound = true;

  const startParsedBtn = el('start-parsed');
  const fileInput = el('file');
  const dropZone = el('dropzone');
  const fileNameEl = el('file-name');
  const startFileBtn = el('start-file');
  const cancelBtn = el('cancel');
  const translateBtn = el('translate-btn');
  const exportSrtBtn = el('export-srt');
  const exportVttBtn = el('export-vtt');
  const exportTxtBtn = el('export-txt');
  const copyAllBtn = el('copy-all');
  const clearBtn = el('clear-list');

  const keyInput = el('api-key');
  const baseInput = el('api-base');
  const asrInput = el('asr-model');
  const llmInput = el('llm-model');
  const saveCfgBtn = el('cfg-save');
  const resetCfgBtn = el('cfg-reset');

  function syncConfigInputs() {
    const cfg = getEngineConfig();
    if (keyInput) keyInput.value = cfg.apiKey;
    if (baseInput) baseInput.value = cfg.apiBase;
    if (asrInput) asrInput.value = cfg.asrModel;
    if (llmInput) llmInput.value = cfg.llmModel;
  }
  syncConfigInputs();

  function selectLocalMedia(file) {
    if (!file) return;
    selectedLocalFile = file;
    if (fileNameEl) {
      const mb = (file.size / (1024 * 1024)).toFixed(1);
      fileNameEl.textContent = `已选文件：${file.name}（${mb} MB）`;
    }
    updateActionStates();
  }

  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const f = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (f) selectLocalMedia(f);
    });
  }

  if (dropZone) {
    ['dragenter', 'dragover'].forEach(evt => {
      dropZone.addEventListener(evt, e => {
        e.preventDefault();
        dropZone.classList.add('is-dragging');
      });
    });
    ['dragleave', 'drop'].forEach(evt => {
      dropZone.addEventListener(evt, e => {
        e.preventDefault();
        dropZone.classList.remove('is-dragging');
      });
    });
    dropZone.addEventListener('drop', e => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) selectLocalMedia(f);
    });
  }

  if (startParsedBtn) startParsedBtn.addEventListener('click', handleExtractFromParsed);
  if (startFileBtn) startFileBtn.addEventListener('click', () => handleExtractFromFile(selectedLocalFile));

  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      cancelRequested = true;
      if (activeAbortController) {
        try { activeAbortController.abort(); } catch (_) {}
      }
      showStatus('正在取消当前识别任务…', 'info');
    });
  }

  if (translateBtn) translateBtn.addEventListener('click', () => handleTranslate());

  if (exportSrtBtn) {
    exportSrtBtn.addEventListener('click', () => {
      if (!segments.length) return;
      const content = buildExportContent(segments, 'srt', getEffectiveTrackMode());
      downloadTextFile(content, 'srt', 'text/plain');
      showStatus('已导出 .srt 字幕文件！可直接拖入剪映 / PR / 必剪轨道使用。', 'success');
    });
  }

  if (exportVttBtn) {
    exportVttBtn.addEventListener('click', () => {
      if (!segments.length) return;
      const content = buildExportContent(segments, 'vtt', getEffectiveTrackMode());
      downloadTextFile(content, 'vtt', 'text/vtt');
      showStatus('已导出 .vtt 字幕文件！', 'success');
    });
  }

  if (exportTxtBtn) {
    exportTxtBtn.addEventListener('click', () => {
      if (!segments.length) return;
      const content = buildExportContent(segments, 'txt', getEffectiveTrackMode());
      downloadTextFile(content, 'txt', 'text/plain');
      showStatus('已导出纯文本 .txt 文稿！', 'success');
    });
  }

  if (copyAllBtn) {
    copyAllBtn.addEventListener('click', async () => {
      if (!segments.length) return;
      const content = buildExportContent(segments, 'txt', getEffectiveTrackMode());
      try {
        await navigator.clipboard.writeText(content);
        showStatus('全部字幕文稿已复制到剪贴板！', 'success');
      } catch (_) {
        const ta = document.createElement('textarea');
        ta.value = content;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showStatus('全部字幕文稿已复制到剪贴板！', 'success');
      }
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      segments = [];
      renderSubtitleList();
      showStatus('已清空当前字幕列表。', 'info');
    });
  }

  if (saveCfgBtn) {
    saveCfgBtn.addEventListener('click', () => {
      writeStorage(SUB_KEY_STORAGE, keyInput ? keyInput.value : '');
      writeStorage(SUB_BASE_STORAGE, baseInput ? baseInput.value : DEFAULT_SF_BASE);
      writeStorage(SUB_ASR_MODEL_STORAGE, asrInput ? asrInput.value : DEFAULT_ASR_MODEL);
      writeStorage(SUB_LLM_MODEL_STORAGE, llmInput ? llmInput.value : DEFAULT_LLM_MODEL);
      syncConfigInputs();
      refreshCloudSubtitleStatus();
      showStatus('开源字幕引擎配置已保存至本机浏览器！', 'success');
    });
  }

  if (resetCfgBtn) {
    resetCfgBtn.addEventListener('click', () => {
      writeStorage(SUB_KEY_STORAGE, '');
      writeStorage(SUB_BASE_STORAGE, '');
      writeStorage(SUB_ASR_MODEL_STORAGE, '');
      writeStorage(SUB_LLM_MODEL_STORAGE, '');
      syncConfigInputs();
      refreshCloudSubtitleStatus();
      showStatus('已恢复默认开源模型配置（FunAudioLLM/SenseVoiceSmall + Qwen/Qwen3-8B）。', 'info');
    });
  }

  notifyParsedVideoChanged();
  refreshCloudSubtitleStatus();
}
