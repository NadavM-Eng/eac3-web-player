// Demo page for people to try the library by hand: open a local film (drag and drop or file picker), a web address,
// or one of the generated test films; switch sound tracks; watch what the player is doing.
import { Eac3Player, type AudioTrackInfo } from '../../src/index'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const video = $<HTMLVideoElement>('v')
let player: Eac3Player | null = null

const fmtTime = (s: number) => `${s.toFixed(1)} s`
const fmtRate = (b: number | null) => (b == null ? '…' : `${((b * 8) / 1e6).toFixed(2)} Mb/s`)
const trackLabel = (t: AudioTrackInfo) => {
  const lang = t.language && t.language !== 'und' ? `${t.language} · ` : ''
  const how = t.path === 'flac' ? `decoded here → FLAC, ${t.channels} → ${t.outputChannels} ch` : t.path === 'copy' ? `played by the browser, ${t.channels} ch` : 'cannot be played'
  return `${lang}${t.codec.toUpperCase()} — ${how}`
}

function renderTracks() {
  const box = $('tracks')
  if (!player || player.audioTracks.length === 0) {
    box.innerHTML = `<span class="note">${player ? 'This film has no sound track.' : 'Open a film first.'}</span>`
    return
  }
  box.replaceChildren(
    ...player.audioTracks.map((t, i) => {
      const b = document.createElement('button')
      b.textContent = trackLabel(t)
      b.setAttribute('aria-pressed', String(i === player!.audioTrack))
      b.disabled = t.path === 'unsupported'
      b.onclick = () => void player?.setAudioTrack(i).catch((e: Error) => showError(e.message))
      return b
    }),
  )
}

function showError(msg: string | null) {
  const el = $('error')
  el.hidden = !msg
  el.textContent = msg ?? ''
  $('retryRow').hidden = !msg
}

function open(source: string | Blob, name: string) {
  player?.destroy()
  showError(null)
  $('film').textContent = name
  const p = new Eac3Player(video, source)
  player = p
  p.addEventListener('trackschange', renderTracks)
  p.addEventListener('error', (e) => {
    const err = (e as CustomEvent<{ kind: string; message: string }>).detail
    showError(`${err.kind}: ${err.message}`)
  })
  p.ready.then(
    () => {
      renderTracks()
      void video.play().catch(() => undefined)
    },
    () => undefined,
  )
}

setInterval(() => {
  const state = $('state')
  if (!player) return
  const s = player.stats()
  state.textContent = s.state
  state.className = `badge ${s.state}`
  const vt = player.videoTrack
  $('picture').textContent = vt ? `${vt.codec.toUpperCase()} ${vt.width}×${vt.height} — copied, not decoded` : '—'
  const at = player.audioTracks[player.audioTrack]
  $('sound').textContent = at ? trackLabel(at) : player.audioTracks.length ? '—' : 'none'
  $('ahead').textContent = `picture ${fmtTime(s.videoAhead)}${s.audioAhead == null ? '' : ` · sound ${fmtTime(s.audioAhead)}`}`
  $('rate').textContent = `picture ${fmtRate(s.videoBytesPerSecond)}${s.audioBytesPerSecond == null && !at ? '' : ` · sound ${fmtRate(s.audioBytesPerSecond)}`}`
  $('restarts').textContent = String(Math.max(0, s.restarts))
}, 500)

$('retry').onclick = () => {
  showError(null)
  void player?.retry()
}

// local files
const drop = $('drop')
const file = $<HTMLInputElement>('file')
drop.onclick = () => file.click()
drop.onkeydown = (e) => {
  if (e.key === 'Enter' || e.key === ' ') file.click()
}
file.onchange = () => {
  const f = file.files?.[0]
  if (f) open(f, f.name)
}
drop.ondragover = (e) => {
  e.preventDefault()
  drop.classList.add('over')
}
drop.ondragleave = () => drop.classList.remove('over')
drop.ondrop = (e) => {
  e.preventDefault()
  drop.classList.remove('over')
  const f = e.dataTransfer?.files[0]
  if (f) open(f, f.name)
}

// web address
$('openUrl').onclick = () => {
  const u = $<HTMLInputElement>('url').value.trim()
  if (u) open(u, u)
}

// generated test films (served beside this page when they exist)
fetch('manifest.json')
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error('no test films'))))
  .then((m: Record<string, { file: string }>) => {
    const box = $('films')
    box.replaceChildren(
      ...Object.entries(m).map(([name, f]) => {
        const b = document.createElement('button')
        b.textContent = name
        b.onclick = () => open('/' + f.file.replace(/^media\//, ''), name)
        return b
      }),
    )
  })
  .catch(() => {
    $('films').innerHTML = '<span class="note">No test films yet (npm run media).</span>'
  })

;(window as unknown as { demo: { open: typeof open; player: () => Eac3Player | null } }).demo = { open, player: () => player }
document.body.dataset.ready = '1'
