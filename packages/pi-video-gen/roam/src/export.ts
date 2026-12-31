import { strToU8, Zip, ZipPassThrough } from 'fflate';
import { connectLimiter, type useMix } from './Audio';
import { tr } from './locale';
import { type Shot, timeline, unknownDuration } from './project';
import { fps, totalFrames } from './timing';

type Tracks = ReturnType<typeof useMix>['tracks'];

// PCM16 stereo, generated locally from the same clips and offsets as the review mix.
async function mixdown(tracks: Tracks, seconds: number, signal: AbortSignal) {
  signal.throwIfAborted();
  // The renderer pads the mix with silence. Avoid allocating full-length PCM for long boards.
  const audioEnd = Math.max(
    0,
    ...tracks.map((t) =>
      t.muted || !t.level || t.offset >= seconds ? 0 : t.offset + (t.buffer?.duration ?? 0),
    ),
  );
  const mixSeconds = seconds <= 300 ? seconds : Math.max(1, Math.min(seconds, audioEnd));
  if (mixSeconds > 300)
    throw Error(
      tr(
        '混音导出最长 5 分钟，请将音轨前移或静音。',
        'Audio mixes can be up to five minutes. Move tracks earlier or mute them.',
      ),
    );
  const rate = 48000,
    ctx = new OfflineAudioContext(2, Math.round(mixSeconds * rate), rate),
    limiter = connectLimiter(ctx);
  for (const { buffer, offset, level, muted, name, blob } of tracks) {
    if ((!buffer && !name && !blob) || muted || !level || offset >= seconds) continue;
    if (!buffer)
      throw Error(
        tr(
          '请等待音频读取完成，或将不可用的轨道静音。',
          'Wait for audio to load or mute unavailable tracks.',
        ),
      );
    const source = ctx.createBufferSource(),
      gain = ctx.createGain();
    source.buffer = buffer;
    gain.gain.value = level / 100;
    source.connect(gain).connect(limiter);
    source.start(offset);
  }
  const result = await ctx.startRendering();
  signal.throwIfAborted();
  const size = result.length * 4,
    bytes = new Uint8Array(44 + size),
    v = new DataView(bytes.buffer);
  bytes.set(strToU8('RIFF'));
  v.setUint32(4, size + 36, true);
  bytes.set(strToU8('WAVEfmt '), 8);
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 16, true);
  bytes.set(strToU8('data'), 36);
  v.setUint32(40, size, true);
  for (let ch = 0; ch < 2; ch++) {
    const channel = result.getChannelData(ch);
    for (let i = 0; i < result.length; i++)
      v.setInt16(
        44 + i * 4 + ch * 2,
        Math.round(32767 * Math.max(-1, Math.min(1, channel[i]))),
        true,
      );
  }
  return bytes;
}
export async function exportTimeline(
  title: string,
  shots: Shot[],
  tracks: Tracks,
  signal: AbortSignal,
  isCurrent?: () => Promise<boolean>,
) {
  signal.throwIfAborted();
  const checkCurrent = async () => {
    if (isCurrent && !(await isCurrent()))
      throw Error(
        tr(
          '其他窗口已保存更新版本，请重新打开视频工作台后再导出',
          'Another window saved a newer draft. Reopen Video Studio before exporting.',
        ),
      );
  };
  await checkCurrent();
  const parts: Blob[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    parts.push(new Blob([chunk]));
  });
  function entry(path: string) {
    const file = new ZipPassThrough(path);
    zip.add(file);
    return file;
  }
  const segments = [];
  const spans = timeline(shots);
  if (spans.some((s) => unknownDuration(s.url)))
    throw Error(
      tr(
        '当前版本中有时长未知的视频，请更换或移除后再导出。',
        'Replace or remove clips with unknown durations before exporting.',
      ),
    );
  const seconds = totalFrames(spans) / fps;
  if (spans.some((s) => s.frames < fps / 2 || s.frames > 300 * fps))
    throw Error(
      tr(
        '合成包要求每段素材时长在 0.5 到 300 秒之间。',
        'Each clip must be between 0.5 and 300 seconds long.',
      ),
    );
  for (const [i, shot] of spans.entries()) {
    signal.throwIfAborted();
    const { url, video } = shot,
      id = `shot-${i + 1}`;
    const response = await fetch(url, { signal });
    signal.throwIfAborted();
    if (!response.ok || !response.body) throw Error(tr('素材读取失败', 'Could not read media'));
    const ext = response.headers.get('content-type')?.split(/[;/]/)[1] ?? '';
    if (!['jpeg', 'png', 'webp', 'mp4', 'webm'].includes(ext))
      throw Error(tr('不支持的素材格式', 'Unsupported media format'));
    const path = `media/${id}.${ext}`;
    const file = entry(path);
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      file.push(value);
    }
    file.push(new Uint8Array(), true);
    segments.push({
      id,
      durationSec: shot.frames / fps,
      ...(video
        ? {
            video: path,
            fit: 'cover',
            loop: true,
            sourceAudio: { muted: true },
          }
        : { image: path, motion: 'kenburns-in' }),
      ...(i === 0 && title.trim() ? { overlay: { title: title.trim(), position: 'center' } } : {}),
    });
  }
  const bgm = 'media/mix.wav';
  const audio = await mixdown(tracks, seconds, signal);
  signal.throwIfAborted();
  entry(bgm).push(audio, true);
  const spec = {
    title,
    output: { resolution: '1920x1080', fps, codec: 'h264' },
    bgm,
    bgmVolume: 1,
    segments,
  };
  entry('.video-gen/studio/timeline-input.json').push(strToU8(JSON.stringify(spec, null, 2)), true);
  entry('README.txt').push(
    strToU8(
      tr(
        '请解压到空目录，使用支持 bgmVolume 和 loop 的 pi-video-gen 在此启动 Pi，执行：\n/video-gen compose .video-gen/studio/timeline-input.json\n\n这是 FFmpeg 合成工程，不是播放器录屏。短视频循环填满镜头，已混音轨 media/mix.wav 按原音量合成。旧版合成器会降低音量或拒绝短视频，请先更新。\n',
        'Unzip into an empty directory. Start Pi there with a version of pi-video-gen that supports bgmVolume and loop. Run\n/video-gen compose .video-gen/studio/timeline-input.json\n\nFFmpeg loops short clips to fill each shot and uses media/mix.wav at its original level. Older versions may reduce the volume or reject short clips.\n',
      ) +
        (segments.some((segment) => 'video' in segment && segment.video.endsWith('.webm'))
          ? tr(
              '本工程含 WebM，请将 pi-video-gen.ffmpegPath 指向带 Matroska/WebM 支持的 FFmpeg，FFprobe 应位于同一目录。\n',
              'For WebM, point pi-video-gen.ffmpegPath to FFmpeg with Matroska/WebM support. Keep FFprobe in the same directory.\n',
            )
          : ''),
    ),
    true,
  );
  zip.end();
  signal.throwIfAborted();
  await checkCurrent();
  signal.throwIfAborted();
  const link = document.createElement('a');
  link.download = `pi-video-${Date.now()}.zip`;
  link.href = URL.createObjectURL(new Blob(parts, { type: 'application/zip' }));
  try {
    signal.throwIfAborted();
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
}
