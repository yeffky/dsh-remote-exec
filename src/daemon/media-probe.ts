/** Read bounded, non-content media metadata from a local file with ffprobe. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { extname } from 'node:path'

const execFileAsync = promisify(execFile)
const PROBE_TIMEOUT_MS = 15_000
const MAX_PROBE_OUTPUT_BYTES = 64 * 1024
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif'])

export interface MediaMetadata {
  readonly mediaType: 'video' | 'audio' | 'image'
  readonly durationUs: number | null
  readonly width: number | null
  readonly height: number | null
  readonly frameRateNumerator: number | null
  readonly frameRateDenominator: number | null
  readonly videoCodec: string | null
  readonly audioCodec: string | null
  readonly audioTrackCount: number
}

interface FfprobeOutput {
  readonly format?: { readonly duration?: string }
  readonly streams?: readonly {
    readonly codec_type?: string
    readonly codec_name?: string
    readonly width?: number
    readonly height?: number
    readonly avg_frame_rate?: string
    readonly r_frame_rate?: string
    readonly duration?: string
  }[]
}

/** Return media facts without including the source path or media content. */
export async function probeMediaFile(filePath: string, ffprobePath = 'ffprobe', signal?: AbortSignal): Promise<MediaMetadata> {
  let stdout: string
  try {
    const result = await execFileAsync(ffprobePath, [
      '-v', 'error', '-show_entries',
      'format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration',
      '-of', 'json', filePath,
    ], { windowsHide: true, timeout: PROBE_TIMEOUT_MS, maxBuffer: MAX_PROBE_OUTPUT_BYTES, ...(signal ? { signal } : {}) })
    stdout = result.stdout
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    throw new Error(`media-metadata-unavailable: ${classifyProbeFailure(error)}`)
  }

  let parsed: FfprobeOutput
  try {
    parsed = JSON.parse(stdout) as FfprobeOutput
  } catch {
    throw new Error('media-metadata-unavailable: ffprobe returned invalid metadata')
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : []
  const video = streams.find(stream => stream.codec_type === 'video')
  const audio = streams.filter(stream => stream.codec_type === 'audio')
  const image = IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase())
  const mediaType = image ? 'image' : video ? 'video' : audio.length > 0 ? 'audio' : undefined
  if (mediaType === undefined) throw new Error('media-metadata-unavailable: no supported media stream was found')

  const durationSeconds = parseDuration(parsed.format?.duration)
    ?? Math.max(0, ...streams.map(stream => parseDuration(stream.duration) ?? 0)
      .filter(duration => duration > 0))
  const durationUs = image ? null : durationSeconds > 0 ? Math.round(durationSeconds * 1_000_000) : null
  if (!image && durationUs === null) throw new Error('media-metadata-unavailable: media duration is missing')
  const frameRate = video ? parseRational(video.avg_frame_rate) ?? parseRational(video.r_frame_rate) : undefined

  return {
    mediaType,
    durationUs,
    width: positiveInteger(video?.width),
    height: positiveInteger(video?.height),
    frameRateNumerator: frameRate?.numerator ?? null,
    frameRateDenominator: frameRate?.denominator ?? null,
    videoCodec: safeCodec(video?.codec_name),
    audioCodec: safeCodec(audio[0]?.codec_name),
    audioTrackCount: audio.length,
  }
}

function classifyProbeFailure(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'ffprobe invocation failed'
  const failure = error as { readonly code?: unknown; readonly killed?: unknown }
  if (failure.code === 'ENOENT') return 'ffprobe executable could not be started'
  if (failure.code === 'EACCES' || failure.code === 'EPERM') return 'ffprobe execution was denied'
  if (failure.code === 'ETIMEDOUT' || failure.killed === true) return 'ffprobe timed out'
  if (typeof failure.code === 'number') return 'ffprobe could not read the media file'
  return 'ffprobe invocation failed'
}

function parseDuration(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+(?:\.\d+)?$/.test(value)) return undefined
  const duration = Number(value)
  return Number.isFinite(duration) && duration > 0 && duration <= 10_800 ? duration : undefined
}

function parseRational(value: string | undefined): { numerator: number; denominator: number } | undefined {
  if (value === undefined) return undefined
  const match = /^(\d{1,8})\/(\d{1,8})$/.exec(value)
  if (!match) return undefined
  const numerator = Number(match[1])
  const denominator = Number(match[2])
  return numerator > 0 && denominator > 0 ? { numerator, denominator } : undefined
}

function positiveInteger(value: number | undefined): number | null {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null
}

function safeCodec(value: string | undefined): string | null {
  return value !== undefined && /^[a-zA-Z0-9._-]{1,64}$/.test(value) ? value : null
}
