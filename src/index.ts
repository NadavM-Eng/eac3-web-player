// Public entry point of eac3-web-player.
export { Eac3Player, Eac3PlayerError, probeSupport } from './player.js'
export { canPlayHere } from './support.js'
export type { AudioTrackInfo, Eac3ErrorKind, Eac3PlayerOptions, PlayerState, PlayerStats, VideoTrackInfo } from './types.js'
export type { WindowBudget } from './mse/window.js'
