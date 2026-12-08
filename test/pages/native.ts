// Test page for the native-decoding check (plan D14).
import { probeNativeAudio } from '../../src/nativeProbe'
import { probeSupport } from '../../src/index'
;(window as unknown as Record<string, unknown>).native = { probeNativeAudio, probeSupport }
document.body.dataset.ready = '1'
