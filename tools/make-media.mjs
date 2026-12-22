// Generates the synthetic test films (plan A1.1) into media/ with ffmpeg: a frame counter and a white flash square
// once a second, and a 20 ms beep exactly at each flash, each surround channel at its own pitch (channel-order check).
// Usage: node tools/make-media.mjs [--only name1,name2] [--long]   (--long also makes the 2 h drift file and the
// 6 Mbps reading file)
// Writes media/manifest.json with each file's streams (ffprobe) and SHA-256. Needs ffmpeg and ffprobe on PATH.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { laceAudio } from './lace.mjs'

const OUT = 'media'
const THREADS = '4' // the machine is in use: keep each encode small

// Beep pitch per channel, in ffmpeg channel order (FL FR FC LFE BL/SL BR/SR SL SR)
const PITCH = { FL: 1000, FR: 1250, FC: 1500, LFE: 100, SL: 1750, SR: 2000, BL: 2250, BR: 2500 }
const LAYOUTS = {
  stereo: ['FL', 'FR'],
  '5.1': ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'],
  '7.1': ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'],
}
const BEEP_S = 0.02

/** channel count of the extra ffmpeg layouts used for the layout tests */
const EXTRA_LAYOUTS = { '3.0': 3, '2.1': 3, quad: 4, '4.0': 4, '4.1': 5, '5.0': 5 }

function audioSource(layout, seconds, noise, tone) {
  // one steady tone: any click, hole or wrong track shows (each track at its own pitch)
  if (tone) return ['-f', 'lavfi', '-i', `aevalsrc=0.2*sin(2*PI*${tone}*t)|0.2*sin(2*PI*${tone}*t):c=stereo:s=48000:d=${seconds}`]
  if (EXTRA_LAYOUTS[layout]) {
    const exprs = Array.from({ length: EXTRA_LAYOUTS[layout] }, (_, i) => `0.5*sin(2*PI*${1000 + 250 * i}*t)*lt(mod(t\\,1)\\,${BEEP_S})`)
    return ['-f', 'lavfi', '-i', `aevalsrc=${exprs.join('|')}:c=${layout}:s=48000:d=${seconds}`]
  }
  // noise: independent white noise on every channel (worst case for FLAC size), beeps still on the second
  if (noise) {
    const exprs = LAYOUTS[layout].map((ch, i) => `0.25*(2*random(${i})-1)+0.5*sin(2*PI*${PITCH[ch]}*t)*lt(mod(t\\,1)\\,${BEEP_S})`)
    return ['-f', 'lavfi', '-i', `aevalsrc=${exprs.join('|')}:c=${layout === '5.1' ? '5.1(side)' : layout}:s=48000:d=${seconds}`]
  }
  const exprs = LAYOUTS[layout].map((ch) => `0.5*sin(2*PI*${PITCH[ch]}*t)*lt(mod(t\\,1)\\,${BEEP_S})`)
  return ['-f', 'lavfi', '-i', `aevalsrc=${exprs.join('|')}:c=${layout === '5.1' ? '5.1(side)' : layout}:s=48000:d=${seconds}`]
}

function videoSource(size, rate, seconds, noise = false) {
  // testsrc draws its own frame counter; the box flashes on the first frame of every second; noise makes the picture
  // expensive to compress, for a realistic bitrate
  return ['-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${rate}:duration=${seconds},${noise ? 'noise=alls=12:allf=t,' : ''}drawbox=x=0:y=0:w=iw/6:h=iw/6:color=white:t=fill:enable='lt(mod(t,1),1/${rate})'`]
}

const H264 = (gop) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-bf', '3', '-g', String(gop), '-pix_fmt', 'yuv420p']
const HEVC_HDR10 = [
  '-c:v', 'libx265', '-preset', 'fast', '-crf', '30', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1',
  '-x265-params', 'log-level=error:hdr10=1:hdr10-opt=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400',
]
const VP9 = ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', '-b:v', '400k', '-deadline', 'realtime', '-cpu-used', '8', '-g', '50']
const AV1 = ['-c:v', 'libsvtav1', '-preset', '10', '-crf', '40', '-g', '50']

const AC3 = (k) => ['-c:a', 'ac3', '-b:a', `${k}k`]
const EAC3 = (k) => ['-c:a', 'eac3', '-b:a', `${k}k`]

/** name, container, seconds, video args, audio tracks [{layout, codec}], gop/size options */
const FILES = [
  { name: 'h264-ac3-51', ext: 'mkv', s: 30, v: H264(50), a: [{ layout: '5.1', c: AC3(448) }] },
  { name: 'h264-eac3-51', ext: 'mkv', s: 30, v: H264(50), a: [{ layout: '5.1', c: EAC3(640) }] },
  { name: 'h264-eac3-51-gop10s', ext: 'mkv', s: 30, v: H264(250), a: [{ layout: '5.1', c: EAC3(384) }] },
  { name: 'vp9-eac3-stereo', ext: 'mkv', s: 30, v: VP9, a: [{ layout: 'stereo', c: EAC3(192) }] },
  { name: 'hevc10-hdr10-eac3-51', ext: 'mkv', s: 30, v: HEVC_HDR10, a: [{ layout: '5.1', c: EAC3(640) }] },
  { name: 'av1-ac3-51', ext: 'mkv', s: 30, v: AV1, a: [{ layout: '5.1', c: AC3(448) }] },
  { name: 'h264-aac-plus-eac3', ext: 'mkv', s: 30, v: H264(50), a: [{ layout: 'stereo', c: ['-c:a', 'aac', '-b:a', '160k'] }, { layout: '5.1', c: EAC3(640) }] },
  { name: 'h264-eac3-51-noise', ext: 'mkv', s: 30, v: H264(50), a: [{ layout: '5.1', c: EAC3(640), noise: true }] },
  { name: 'h264-eac3-stereo-noise', ext: 'mkv', s: 30, v: H264(50), a: [{ layout: 'stereo', c: EAC3(256), noise: true }] },
  // speaker layouts the channel count alone cannot tell apart (AC-3 acmod / LFE)
  ...['3.0', '2.1', 'quad', '4.0', '4.1', '5.0'].map((l) => ({ name: `layout-ac3-${l}`, ext: 'mkv', s: 10, v: H264(50), a: [{ layout: l, c: AC3(256) }] })),
  // sparse key frames (10 s) with dense 5.1 sound: the long-GOP case of review 3
  { name: 'h264-gop10s-eac3-51-noise', ext: 'mkv', s: 30, v: H264(250), a: [{ layout: '5.1', c: EAC3(640), noise: true }] },
  // AC-3 that switches layout mid-way without re-encoding (5.1, then 2.0, then 5.1), as a broadcast recording does
  { name: 'h264-ac3-layout-change', ext: 'mkv', s: 10, v: H264(50), parts: ['5.1', 'stereo', '5.1'], a: [{ layout: '5.1', c: AC3(256) }] },
  // open groups of pictures (frames after a key frame that refer back past it): eviction must not cut them (x265
  // writes real leading frames; x264 with open-gop=1 did not, so there is no H.264 case)
  { name: '3min-hevc-opengop-eac3-51', ext: 'mkv', s: 180, v: ['-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '32', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-x265-params', 'log-level=error:open-gop=1:keyint=50:bframes=4'], a: [{ layout: '5.1', c: EAC3(384) }] },
  // a one-second hole in the sound (the packets from 8 to 9 s dropped), as a damaged recording has: bridged with silence
  { name: 'h264-eac3-gap', ext: 'mkv', s: 20, v: H264(50), a: [{ layout: 'stereo', c: EAC3(192) }], bsf: 'noise=drop=between(pts*tb\\,8\\,8.99)' },
  // three damaged sound frames (bytes changed in place at 10.0, 10.5 and 15.0 s): FFmpeg cannot decode them
  { name: 'h264-eac3-51-corrupt', ext: 'mkv', s: 30, v: H264(50), a: [{ layout: '5.1', c: EAC3(640) }], bsf: 'noise=amount=if(between(pts*tb\\,10\\,10.031)+between(pts*tb\\,10.5\\,10.531)+between(pts*tb\\,15\\,15.031)\\,4\\,0)' },
  // two Opus tracks, eight frames to a block (as mkvmerge writes them) and no default duration: the last frames of a
  // cluster carry no time of their own
  { name: 'h264-opus-laced-2tracks', ext: 'mkv', s: 40, v: H264(50), lace: 8, a: [440, 660].map((tone) => ({ layout: 'stereo', tone, c: ['-c:a', 'libopus', '-b:a', '96k'] })) },
  // a picture with no sound track
  { name: 'h264-video-only', ext: 'mkv', s: 20, v: H264(50), a: [] },
  { name: 'mp4-h264-eac3-51', ext: 'mp4', s: 30, v: H264(50), a: [{ layout: '5.1', c: EAC3(640) }] },
  { name: 'mp4-h264-ac3-stereo', ext: 'mp4', s: 30, v: H264(50), a: [{ layout: 'stereo', c: AC3(192) }] },
  { name: '10min-h264-eac3-51', ext: 'mkv', s: 600, v: H264(50), a: [{ layout: '5.1', c: EAC3(384) }] },
  { name: '10min-h264-ac3-stereo', ext: 'mkv', s: 600, v: H264(50), a: [{ layout: 'stereo', c: AC3(192) }] },
  { name: '10min-mp4-h264-eac3-51', ext: 'mp4', s: 600, v: H264(50), a: [{ layout: '5.1', c: EAC3(384) }] },
  // 6 min at a real film's bitrate (about 6 Mbps, 270 MB) with 5.1 noise (FLAC at about 214 KB/s): reading the file
  // once and no restarts on a link not much faster than the film (the test films above are 0.1-0.4 Mbps)
  { name: '6min-720p-6mbps-eac3-51-noise', ext: 'mkv', s: 360, size: '1280x720', vnoise: true, v: ['-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '5400k', '-maxrate', '6500k', '-bufsize', '13M', '-g', '50', '-bf', '3', '-pix_fmt', 'yuv420p'], a: [{ layout: '5.1', c: EAC3(640), noise: true }], long: true },
  // 2 h, tiny picture, for long-run drift (about 120 MB)
  { name: '2h-tiny-h264-eac3-stereo', ext: 'mkv', s: 7200, size: '160x90', v: H264(50), a: [{ layout: 'stereo', c: EAC3(96) }], long: true },
]
// Not possible with ffmpeg's own encoders (it writes E-AC-3 up to 5.1, no Atmos, no dependent substreams):
// 7.1 E-AC-3, E-AC-3 with Atmos (JOC) and Dolby Vision come from the real-file set (plan A1.2).

function sha256(path) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(path).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject)
  })
}

function make(f) {
  if (f.parts) return makeJoined(f)
  const out = join(OUT, `${f.name}.${f.ext}`)
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-threads', THREADS, ...videoSource(f.size ?? '640x360', 25, f.s, f.vnoise)]
  for (const t of f.a) args.push(...audioSource(t.layout, f.s, t.noise, t.tone))
  args.push('-map', '0:v')
  f.a.forEach((_, i) => args.push('-map', `${i + 1}:a`))
  args.push(...f.v)
  f.a.forEach((t, i) => {
    // per-stream audio options: -c:a:N, -b:a:N
    for (let k = 0; k < t.c.length; k += 2) args.push(`${t.c[k]}:${i}`, t.c[k + 1])
  })
  // a bitstream filter on the sound (damage made on purpose)
  if (f.bsf) args.push('-bsf:a', f.bsf)
  if (f.ext === 'mp4') args.push('-movflags', '+faststart')
  // lacing changes the clusters, so their checksums are left out
  if (f.lace) args.push('-write_crc32', '0')
  args.push(out)
  execFileSync('ffmpeg', args, { stdio: 'inherit' })
  if (f.lace) laceAudio(out, f.a.map((_, i) => i + 2), f.lace)
  return out
}

/** Encodes each part (same picture settings, audio layout per part) and joins them without re-encoding. */
function makeJoined(f) {
  const out = join(OUT, `${f.name}.${f.ext}`)
  const dir = join(OUT, `.parts-${f.name}`)
  mkdirSync(dir, { recursive: true })
  const list = []
  f.parts.forEach((layout, i) => {
    const part = make({ ...f, parts: undefined, name: `.parts-${f.name}/p${i}`, a: [{ layout, c: f.a[0].c }] })
    list.push(`file '${part.split(/[\\/]/).pop()}'`)
  })
  writeFileSync(join(dir, 'list.txt'), list.join('\n'))
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', join(dir, 'list.txt'), '-c', 'copy', out], { stdio: 'inherit' })
  rmSync(dir, { recursive: true, force: true })
  return out
}

function probe(path) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], { encoding: 'utf8' }))
  return {
    duration: Number(j.format.duration),
    bytes: Number(j.format.size),
    streams: j.streams.map((s) => ({
      index: s.index,
      type: s.codec_type,
      codec: s.codec_name,
      profile: s.profile,
      ...(s.codec_type === 'video' ? { size: `${s.width}x${s.height}`, pixfmt: s.pix_fmt, color: s.color_transfer ?? null } : {}),
      ...(s.codec_type === 'audio' ? { channels: s.channels, layout: s.channel_layout, rate: Number(s.sample_rate) } : {}),
    })),
  }
}

const argv = process.argv.slice(2)
const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1].split(',') : null
const long = argv.includes('--long')
mkdirSync(OUT, { recursive: true })
const manifest = {}
for (const f of FILES) {
  if (only && !only.includes(f.name)) continue
  if (f.long && !long && !only) continue
  const started = Date.now()
  const out = make(f)
  manifest[f.name] = { file: out.replace(/\\/g, '/'), ...probe(out), sha256: await sha256(out) }
  console.log(`${f.name}: ${(statSync(out).size / 1e6).toFixed(1)} MB in ${((Date.now() - started) / 1000).toFixed(0)} s`)
}
const path = join(OUT, 'manifest.json')
const prev = existsSync(path) ? JSON.parse((await import('node:fs')).readFileSync(path, 'utf8')) : {}
writeFileSync(path, JSON.stringify({ ...prev, ...manifest }, null, 2))
console.log(`manifest: ${Object.keys({ ...prev, ...manifest }).length} files`)
