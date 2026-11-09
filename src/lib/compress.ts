/**
 * PDF compression.
 *
 * The default `compressPdf` runs a two-phase pipeline:
 *   Phase 1 — image recompression (pdf-lib + canvas)
 *      Re-encode embedded RGB / gray rasters (JPEG / FlateDecode-PNG) as
 *      smaller JPEGs, optionally downsampled. Only the stored base samples are
 *      re-encoded; the image keeps its other keys — SMask / Mask (a seal's
 *      transparency), ICC colour space, … Images we can't re-encode without a
 *      visible change (CMYK and other colour spaces, colour-key masks, /Decode
 *      arrays) are left as they are. Text, fonts, and vectors are untouched.
 *   Phase 2 — MuPDF structural pass (lazy-loaded WASM)
 *      Subset fonts, garbage-collect with deduplication, repack object
 *      streams. Content-stream clean/sanitize is tried on a fresh copy and kept
 *      only when every page's text still matches the original — on some PDFs
 *      it wipes all text. If even the plain save changes text, the original
 *      file is returned.
 *
 * For files where phase 1 + 2 still can't shrink things meaningfully (e.g.
 * already-optimal PDFs dominated by signature data), `forceCompressPdf`
 * rasterizes every page to JPEG and rebuilds — destroys selectable text but
 * always produces a smaller file.
 *
 * After compression we walk the output's indirect objects with pdf-lib and
 * report a size breakdown so the UI can tell the user where the bytes are.
 *
 * MuPDF is AGPL-3.0-or-later. Fine for open-source / personal use; commercial
 * closed-source distribution requires a license from Artifex.
 */

import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  type PDFObject,
  PDFRawStream,
  PDFRef,
  PDFStream,
} from 'pdf-lib'
import { loadPdfJs } from './pdfOps'
import { pick } from '../i18n'
import compressMessages from '../i18n/messages/compress'

/* ---------- Tunables ---------- */

export type CompressionLevel = 'higher-quality' | 'recommended' | 'smaller-size'

export const DEFAULT_COMPRESSION_LEVEL: CompressionLevel = 'recommended'

/**
 * Per-level recompression settings. Matches the "Higher quality / Recommended
 * / Smaller size" tiers commercial PDF tools (SmallPDF, iLovePDF) expose.
 *
 * Tuned so 'recommended' keeps small text in scanned documents readable while
 * still cutting size meaningfully; 'higher-quality' is near-original; and
 * 'smaller-size' is the aggressive setting (best for image-heavy PDFs you
 * just need to email).
 */
const LEVEL_PRESETS: Record<CompressionLevel, { imageQuality: number; maxImagePx: number }> = {
  'higher-quality': { imageQuality: 0.88, maxImagePx: 2400 },
  recommended: { imageQuality: 0.8, maxImagePx: 2000 },
  'smaller-size': { imageQuality: 0.65, maxImagePx: 1280 },
}

const FORCE_DEFAULTS: ForceCompressOptions = {
  dpi: 120,
  imageQuality: 0.6,
}

/* ---------- Types ---------- */

export interface ImageRecompressStats {
  imagesFound: number
  imagesReplaced: number
  bytesSaved: number
  jpegHandled: number
  flateHandled: number
  otherSkipped: number
}

export interface StructureBreakdown {
  totalBytes: number
  images: number
  imageCount: number
  fonts: number
  fontCount: number
  signatures: number
  signatureCount: number
  contentStreams: number
  metadata: number
  other: number
}

export interface CompressResult {
  bytes: Uint8Array
  originalSize: number
  outputSize: number
  imageStats: ImageRecompressStats
  breakdown: StructureBreakdown
}

export interface ForceCompressOptions {
  dpi: number
  imageQuality: number
}

export interface ForceCompressResult {
  bytes: Uint8Array
  originalSize: number
  outputSize: number
  pages: number
}

export type ProgressFn = (status: string) => void
export type ProgressFnDetailed = (current: number, total: number, status: string) => void

/* ---------- MuPDF lazy loader ----------
 * Imported on first use so the ~12 MB WASM only downloads when the user
 * actually clicks Compress. Browser caches it for subsequent runs.
 */

let mupdfPromise: Promise<typeof import('mupdf')> | null = null
const getMupdf = () => (mupdfPromise ??= import('mupdf'))

/* ---------- Public API ---------- */

export async function compressPdf(
  file: File,
  level: CompressionLevel = DEFAULT_COMPRESSION_LEVEL,
  onProgress?: ProgressFn,
): Promise<CompressResult> {
  const originalSize = file.size
  const msg = pick(compressMessages).progress

  onProgress?.(msg.reading)
  const inputBytes = new Uint8Array(await file.arrayBuffer())

  const phase1 = await recompressEmbeddedImages(
    inputBytes,
    LEVEL_PRESETS[level],
    (current, total) => onProgress?.(msg.recompressingImage(current, total)),
  )

  let finalBytes: Uint8Array
  try {
    const pass = await runMupdfPass(inputBytes, phase1.bytes, onProgress)
    finalBytes = pass.bytes
    if (pass.keptOriginal) {
      // Output is the untouched original — none of phase 1's replacements made it.
      phase1.stats.imagesReplaced = 0
      phase1.stats.bytesSaved = 0
    }
  } catch {
    // mupdf failed — fall back to the phase-1 result so users still get something
    finalBytes = phase1.bytes
  }

  onProgress?.(msg.analyzing)
  const breakdown = await analyzeStructure(finalBytes)

  return {
    bytes: finalBytes,
    originalSize,
    outputSize: finalBytes.byteLength,
    imageStats: phase1.stats,
    breakdown,
  }
}

export async function forceCompressPdf(
  file: File,
  options: ForceCompressOptions = FORCE_DEFAULTS,
  onProgress?: ProgressFnDetailed,
): Promise<ForceCompressResult> {
  const originalSize = file.size
  const src = await loadPdfJs(file)
  const out = await PDFDocument.create()
  const totalPages = src.numPages
  const msg = pick(compressMessages).progress

  for (let i = 1; i <= totalPages; i++) {
    onProgress?.(i - 1, totalPages, msg.rasterizingPage(i, totalPages))

    const page = await src.getPage(i)
    const viewport = page.getViewport({ scale: options.dpi / 72 })
    const canvas = makeCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
    await page.render({ canvasContext: canvas.getContext('2d')!, viewport }).promise

    const jpgBuf = await canvasToJpegArrayBuffer(canvas, options.imageQuality)
    const jpg = await out.embedJpg(jpgBuf)
    const newPage = out.addPage([canvas.width, canvas.height])
    newPage.drawImage(jpg, { x: 0, y: 0, width: canvas.width, height: canvas.height })

    page.cleanup()
    onProgress?.(i, totalPages, msg.rasterizedPage(i, totalPages))
  }

  const bytes = await out.save({ useObjectStreams: true })
  return { bytes, originalSize, outputSize: bytes.byteLength, pages: totalPages }
}

/* ===========================================================
 * Phase 1 — Image recompression
 * =========================================================== */

interface RecompressOptions {
  imageQuality: number
  maxImagePx: number
}

async function recompressEmbeddedImages(
  bytes: Uint8Array,
  options: RecompressOptions,
  onProgress?: (current: number, total: number) => void,
): Promise<{ bytes: Uint8Array; stats: ImageRecompressStats }> {
  const pdf = await PDFDocument.load(copyBuffer(bytes), { ignoreEncryption: true })

  // First pass: collect refs that are *referenced* as an SMask/Mask by some
  // other image. Those refs are alpha-channel companion streams, not visuals
  // — we must not re-encode them as standalone JPEGs.
  const alphaCompanionRefs = new Set<string>()
  for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue
    const sm = obj.dict.get(PDFName.of('SMask'))
    if (sm) alphaCompanionRefs.add(sm.toString())
    const m = obj.dict.get(PDFName.of('Mask'))
    if (m) alphaCompanionRefs.add(m.toString())
  }

  const candidates: { ref: PDFRef; stream: PDFRawStream }[] = []
  for (const [ref, obj] of pdf.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue
    if (obj.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue
    if (alphaCompanionRefs.has(ref.toString())) continue
    candidates.push({ ref, stream: obj })
  }

  const stats: ImageRecompressStats = {
    imagesFound: candidates.length,
    imagesReplaced: 0,
    bytesSaved: 0,
    jpegHandled: 0,
    flateHandled: 0,
    otherSkipped: 0,
  }

  for (let i = 0; i < candidates.length; i++) {
    const { ref, stream } = candidates[i]
    onProgress?.(i, candidates.length)
    try {
      const rep = await recompressOneImage(pdf, stream, options, stats)
      if (rep) {
        // Rewrite only the encoding keys. Everything else stays on the image —
        // above all SMask / Mask: Hangul PDFs draw a seal (직인) as an image
        // with a /Mask stencil, and dropping it turns the seal into an opaque
        // box over the text. The mask's resolution may differ from the new
        // one (the spec maps both onto the image's unit square); /Matte masks
        // are the exception, and those images keep their size.
        const newDict = stream.dict.clone(pdf.context)
        newDict.delete(PDFName.of('DecodeParms'))
        newDict.delete(PDFName.of('Decode'))
        newDict.set(PDFName.of('Width'), PDFNumber.of(rep.width))
        newDict.set(PDFName.of('Height'), PDFNumber.of(rep.height))
        newDict.set(PDFName.of('ColorSpace'), rep.colorSpace)
        newDict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8))
        newDict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'))
        newDict.set(PDFName.of('Length'), PDFNumber.of(rep.bytes.byteLength))
        pdf.context.assign(ref, PDFRawStream.of(newDict, rep.bytes))
        stats.imagesReplaced += 1
        stats.bytesSaved += stream.contents.byteLength - rep.bytes.byteLength
      }
    } catch {
      stats.otherSkipped += 1
    }
  }
  onProgress?.(candidates.length, candidates.length)

  return { bytes: await pdf.save({ useObjectStreams: true }), stats }
}

async function recompressOneImage(
  pdf: PDFDocument,
  stream: PDFRawStream,
  options: RecompressOptions,
  stats: ImageRecompressStats,
): Promise<{ bytes: Uint8Array; width: number; height: number; colorSpace: PDFObject } | null> {
  const filterKind = imageFilterKind(stream.dict)
  const plan = filterKind === 'other' ? null : planImage(pdf, stream, filterKind)
  if (!plan) {
    stats.otherSkipped += 1
    return null
  }

  // Both decoders return the stored base samples — never composited with the
  // image's SMask / Mask (those stay on the image and the viewer applies them,
  // so baking them in would apply alpha / Matte twice and wash colours out).
  let pixels: ImageData | null = null
  if (filterKind === 'jpeg') {
    stats.jpegHandled += 1
    pixels = await decodeJpegImage(stream)
  } else {
    stats.flateHandled += 1
    pixels = await decodeFlateImage(stream, plan.channels)
  }
  if (!pixels) return null
  // Browsers apply a JPEG's EXIF rotation (PDF viewers don't); a 90°-rotated
  // decode no longer fits the image's unit square.
  if (pixels.width !== numberOf(stream.dict, 'Width') || pixels.height !== numberOf(stream.dict, 'Height')) {
    return null
  }

  const [targetW, targetH] = plan.keepSize
    ? [pixels.width, pixels.height]
    : clampDimensions(pixels.width, pixels.height, options.maxImagePx)
  const canvas = drawPixelsScaled(pixels, targetW, targetH)
  const newBytes = new Uint8Array(await canvasToJpegArrayBuffer(canvas, options.imageQuality))

  // Only replace if we actually saved bytes
  if (newBytes.byteLength >= stream.contents.byteLength) return null
  return { bytes: newBytes, width: targetW, height: targetH, colorSpace: plan.colorSpace }
}

interface ImagePlan {
  /** Colour components of the stored samples (1 = gray, 3 = RGB). */
  channels: 1 | 3
  /** /ColorSpace for the re-encoded (always 3-component) JPEG. */
  colorSpace: PDFObject
  /** Re-encode at the original size (SMask with /Matte must match the image). */
  keepSize: boolean
}

/**
 * Decide whether an image can be re-encoded as an RGB JPEG without a visible
 * change, and with which colour space. `null` = leave the image as it is.
 */
function planImage(pdf: PDFDocument, stream: PDFRawStream, kind: 'jpeg' | 'flate'): ImagePlan | null {
  const d = stream.dict
  // Stencil masks are 1-bit masks, not pictures.
  if (d.get(PDFName.of('ImageMask')) === PDFBool.True) return null
  // Colour-key mask (/Mask [min max …]): transparency hangs on exact sample
  // values, which a lossy re-encode shifts.
  if (d.lookup(PDFName.of('Mask')) instanceof PDFArray) return null
  // Browser decoders ignore /Decode (inverted samples, …).
  if (!isDefaultDecode(d.lookup(PDFName.of('Decode')))) return null
  const bpc = numberOf(d, 'BitsPerComponent')
  if (bpc !== undefined && bpc !== 8) return null

  const color = imageColor(pdf, d.get(PDFName.of('ColorSpace')), kind)
  if (!color) return null

  if (kind === 'jpeg') {
    // /ColorTransform overrides the JPEG's own YCbCr flag; browsers don't know it.
    const dp = d.lookup(PDFName.of('DecodeParms'))
    if (dp instanceof PDFDict && dp.has(PDFName.of('ColorTransform'))) return null
    // The JPEG itself must carry what the dict says (a CMYK JPEG mislabelled
    // as RGB would still be converted by the browser).
    if (jpegComponents(stream.contents) !== color.channels) return null
  }

  const smask = d.lookup(PDFName.of('SMask'))
  const keepSize = smask instanceof PDFStream && smask.dict.has(PDFName.of('Matte'))
  // /Matte holds one value per colour component; a gray image's single value
  // wouldn't fit the RGB JPEG it becomes.
  if (keepSize && color.channels !== 3) return null
  return { ...color, keepSize }
}

/**
 * RGB and gray images only. CMYK, Lab, Indexed, Separation, DeviceN … would
 * shift colour when converted to RGB, so they are skipped. An ICC-profiled RGB
 * image keeps its ICCBased colour space (the samples are the same, only
 * re-encoded). Gray is drawn as R=G=B, which DeviceRGB renders identically to
 * DeviceGray; a gray ICC profile has no such RGB twin, so it's skipped.
 */
function imageColor(
  pdf: PDFDocument,
  raw: PDFObject | undefined,
  kind: 'jpeg' | 'flate',
): Pick<ImagePlan, 'channels' | 'colorSpace'> | null {
  const cs = raw instanceof PDFRef ? pdf.context.lookup(raw) : raw
  if (cs === PDFName.of('DeviceRGB')) return { channels: 3, colorSpace: PDFName.of('DeviceRGB') }
  if (cs === PDFName.of('DeviceGray')) return { channels: 1, colorSpace: PDFName.of('DeviceRGB') }
  // Flate images: device RGB / gray only (the decoder handles nothing else).
  if (kind !== 'jpeg' || !raw || !(cs instanceof PDFArray) || cs.size() < 2) return null
  const family = cs.lookup(0)
  if (family === PDFName.of('ICCBased')) {
    const profile = cs.lookup(1)
    if (profile instanceof PDFStream && numberOf(profile.dict, 'N') === 3) {
      return { channels: 3, colorSpace: raw }
    }
  }
  if (family === PDFName.of('CalRGB')) return { channels: 3, colorSpace: raw }
  return null
}

function isDefaultDecode(decode: PDFObject | undefined): boolean {
  if (!decode) return true
  if (!(decode instanceof PDFArray)) return false
  for (let i = 0; i < decode.size(); i++) {
    const v = decode.lookup(i)
    if (!(v instanceof PDFNumber) || v.asNumber() !== (i % 2 === 0 ? 0 : 1)) return false
  }
  return true
}

/** Colour components declared in a JPEG's SOFn header (0 = not found). */
function jpegComponents(b: Uint8Array): number {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 0
  let i = 2
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) return 0
    const marker = b[i + 1]
    if (marker === 0xff) {
      i += 1 // fill byte
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2 // standalone markers
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return 0 // EOI / SOS before any SOF
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) return i + 9 < b.length ? b[i + 9] : 0
    i += 2 + ((b[i + 2] << 8) | b[i + 3])
  }
  return 0
}

function imageFilterKind(dict: PDFDict): 'jpeg' | 'flate' | 'other' {
  const filter = dict.get(PDFName.of('Filter'))
  const last =
    filter instanceof PDFArray && filter.size() > 0 ? filter.get(filter.size() - 1) : filter
  if (last === PDFName.of('DCTDecode')) return 'jpeg'
  if (last === PDFName.of('FlateDecode')) return 'flate'
  return 'other'
}

async function decodeJpegImage(stream: PDFRawStream): Promise<ImageData | null> {
  const blob = new Blob([copyBuffer(stream.contents)], { type: 'image/jpeg' })
  let bitmap: ImageBitmap
  try {
    // Raw samples, as a PDF viewer reads them: no embedded-ICC conversion to
    // sRGB (the PDF's /ColorSpace governs).
    bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none' })
  } catch {
    return null
  }
  const canvas = makeCanvas(bitmap.width, bitmap.height)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
  bitmap.close?.()
  return canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
}

async function decodeFlateImage(stream: PDFRawStream, channels: 1 | 3): Promise<ImageData | null> {
  const d = stream.dict
  const width = numberOf(d, 'Width')
  const height = numberOf(d, 'Height')
  if (!width || !height) return null

  const bpc = numberOf(d, 'BitsPerComponent') ?? 8
  if (bpc !== 8) return null

  let raw: Uint8Array
  try {
    const buf = await new Response(
      new Blob([copyBuffer(stream.contents)]).stream().pipeThrough(new DecompressionStream('deflate')),
    ).arrayBuffer()
    raw = new Uint8Array(buf)
  } catch {
    return null
  }

  let predictor = 1
  let columns = width
  const dp = d.get(PDFName.of('DecodeParms'))
  if (dp instanceof PDFDict) {
    predictor = numberOf(dp, 'Predictor') ?? 1
    columns = numberOf(dp, 'Columns') ?? width
  }

  let pixels: Uint8Array
  if (predictor === 1) {
    pixels = raw
  } else if (predictor >= 10 && predictor <= 15) {
    pixels = reversePngPredictor(raw, columns, height, channels)
    if (!pixels.length) return null
  } else {
    return null
  }

  if (pixels.length < width * height * channels) return null

  const out = new ImageData(width, height)
  if (channels === 3) {
    for (let p = 0, q = 0; q < out.data.length; p += 3, q += 4) {
      out.data[q] = pixels[p]
      out.data[q + 1] = pixels[p + 1]
      out.data[q + 2] = pixels[p + 2]
      out.data[q + 3] = 255
    }
  } else {
    for (let p = 0, q = 0; q < out.data.length; p += 1, q += 4) {
      const v = pixels[p]
      out.data[q] = out.data[q + 1] = out.data[q + 2] = v
      out.data[q + 3] = 255
    }
  }
  return out
}

/** Reverse the per-row PNG predictor filter (types 0-4). */
function reversePngPredictor(
  raw: Uint8Array,
  width: number,
  height: number,
  channels: number,
): Uint8Array {
  const rowBytes = width * channels
  const out = new Uint8Array(height * rowBytes)
  let prevRow = new Uint8Array(rowBytes)
  let inPos = 0

  for (let y = 0; y < height; y++) {
    if (inPos >= raw.length) return new Uint8Array(0)
    const filter = raw[inPos++]
    const rowEnd = Math.min(inPos + rowBytes, raw.length)
    const row = raw.subarray(inPos, rowEnd)
    inPos = rowEnd
    const outRow = out.subarray(y * rowBytes, (y + 1) * rowBytes)

    for (let x = 0; x < rowBytes; x++) {
      const left = x >= channels ? outRow[x - channels] : 0
      const above = prevRow[x]
      const upperLeft = x >= channels ? prevRow[x - channels] : 0
      const cur = row[x] ?? 0
      let val = cur
      switch (filter) {
        case 1: // Sub
          val = (cur + left) & 0xff
          break
        case 2: // Up
          val = (cur + above) & 0xff
          break
        case 3: // Average
          val = (cur + Math.floor((left + above) / 2)) & 0xff
          break
        case 4: {
          // Paeth
          const p = left + above - upperLeft
          const pa = Math.abs(p - left)
          const pb = Math.abs(p - above)
          const pc = Math.abs(p - upperLeft)
          const pred = pa <= pb && pa <= pc ? left : pb <= pc ? above : upperLeft
          val = (cur + pred) & 0xff
          break
        }
        // 0 (None) and unknown filters: leave val = cur
      }
      outRow[x] = val
    }
    prevRow = outRow
  }
  return out
}

/* ===========================================================
 * Phase 2 — MuPDF structural pass
 * =========================================================== */

type Mupdf = typeof import('mupdf')

/**
 * MuPDF write options. Keys are MuPDF's own option names (the JS binding
 * passes them through as `key=value`; unknown keys are silently ignored).
 */
const MUPDF_SAVE_OPTIONS = {
  compress: true,
  'compress-images': true,
  'compress-fonts': true,
  // Strongest GC mode — removes unreferenced objects AND merges identical
  // streams (sweeps up streams orphaned in phase 1).
  garbage: 'deduplicate',
  objstms: true,
}

/**
 * Content-stream clean + sanitize. Smaller output on most files, but on some
 * (e.g. a PMS manual exported from Hangul) it removes every character from
 * the page, so it only ever runs on a throwaway copy and is checked.
 */
const MUPDF_CLEAN_OPTIONS = { ...MUPDF_SAVE_OPTIONS, clean: true, sanitize: true }

/**
 * Structural pass. `original` is the user's file — the text reference, and
 * what we hand back when MuPDF can't save without changing text.
 */
async function runMupdfPass(
  original: Uint8Array,
  bytes: Uint8Array,
  onProgress?: ProgressFn,
): Promise<{ bytes: Uint8Array; keptOriginal: boolean }> {
  const msg = pick(compressMessages).progress
  onProgress?.(msg.loadingEngine)
  const mupdf = await getMupdf()

  onProgress?.(msg.checkingText)
  const reference = pageTexts(mupdf, original)

  onProgress?.(msg.subsettingFonts)
  const plain = mupdfSave(mupdf, bytes, MUPDF_SAVE_OPTIONS, true)
  onProgress?.(msg.checkingText)
  if (!sameTexts(pageTexts(mupdf, plain), reference)) return { bytes: original, keptOriginal: true }

  // Clean on a freshly opened copy: cleaning rewrites the open document's
  // content streams, so a failed attempt can't be undone on the same doc.
  onProgress?.(msg.optimizing)
  try {
    const cleaned = mupdfSave(mupdf, plain, MUPDF_CLEAN_OPTIONS, false)
    if (cleaned.byteLength < plain.byteLength) {
      onProgress?.(msg.checkingText)
      if (sameTexts(pageTexts(mupdf, cleaned), reference)) return { bytes: cleaned, keptOriginal: false }
    }
  } catch {
    // keep the plain save
  }
  return { bytes: plain, keptOriginal: false }
}

/** Open `bytes` in MuPDF, optionally subset fonts, save with `options`. */
function mupdfSave(mupdf: Mupdf, bytes: Uint8Array, options: Record<string, unknown>, subset: boolean): Uint8Array {
  const doc = mupdf.PDFDocument.openDocument(bytes, 'application/pdf') as InstanceType<Mupdf['PDFDocument']>
  try {
    if (subset) {
      try {
        doc.subsetFonts()
      } catch {
        // Some PDFs have encrypted streams or unusual fonts that trip subsetFonts.
        // Carry on with the structural save.
      }
    }
    const buf = doc.saveToBuffer(options)
    try {
      // asUint8Array() is a view into WASM memory — copy it out before the
      // buffer is freed or the heap grows.
      return buf.asUint8Array().slice()
    } finally {
      buf.destroy()
    }
  } finally {
    doc.destroy()
  }
}

/** Extracted text of every page, as MuPDF reads it. */
function pageTexts(mupdf: Mupdf, bytes: Uint8Array): string[] {
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf')
  try {
    const texts: string[] = []
    const n = doc.countPages()
    for (let i = 0; i < n; i++) {
      const page = doc.loadPage(i)
      try {
        const text = page.toStructuredText()
        texts.push(text.asText())
        text.destroy()
      } finally {
        page.destroy()
      }
    }
    return texts
  } finally {
    doc.destroy()
  }
}

function sameTexts(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i])
}

/* ===========================================================
 * Phase 3 — Structural analysis (for the breakdown UI)
 * =========================================================== */

async function analyzeStructure(bytes: Uint8Array): Promise<StructureBreakdown> {
  const totalBytes = bytes.byteLength
  let pdf: PDFDocument
  try {
    pdf = await PDFDocument.load(copyBuffer(bytes), { ignoreEncryption: true })
  } catch {
    return emptyBreakdown(totalBytes)
  }

  // Pre-pass: which stream refs are referenced as Sig /Contents? (They're
  // raw cryptographic data, not images/fonts/text.)
  const signatureContentRefs = new Set<string>()
  let signatureCount = 0
  let signatureDictBytes = 0
  for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict)) continue
    const type = obj.get(PDFName.of('Type'))
    if (type !== PDFName.of('Sig') && type !== PDFName.of('DocTimeStamp')) continue
    signatureCount += 1
    const contents = obj.get(PDFName.of('Contents'))
    if (contents) signatureContentRefs.add(contents.toString())
    // /Contents in a Sig dict is usually a huge hex string — count the dict's
    // serialized length so the breakdown captures it.
    try {
      signatureDictBytes += obj.toString().length
    } catch {
      // ignore
    }
  }

  let images = 0
  let imageCount = 0
  let fonts = 0
  let fontCount = 0
  let signatures = signatureDictBytes
  let contentStreams = 0
  let metadata = 0
  let categorized = signatureDictBytes

  for (const [ref, obj] of pdf.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue
    const size = obj.contents.byteLength
    const dict = obj.dict
    const subtype = dict.get(PDFName.of('Subtype'))
    const type = dict.get(PDFName.of('Type'))

    if (subtype === PDFName.of('Image')) {
      images += size
      imageCount += 1
      categorized += size
    } else if (isFontStream(subtype, type)) {
      fonts += size
      fontCount += 1
      categorized += size
    } else if (subtype === PDFName.of('XML') || type === PDFName.of('Metadata')) {
      metadata += size
      categorized += size
    } else if (type === PDFName.of('Sig') || signatureContentRefs.has(ref.toString())) {
      signatures += size
      categorized += size
    } else if (!subtype && !type) {
      // Untyped streams are typically page content streams.
      contentStreams += size
      categorized += size
    }
  }

  // Count Font dicts (not streams) too, so the count is meaningful.
  for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.get(PDFName.of('Type')) === PDFName.of('Font')) {
      fontCount += 1
    }
  }

  return {
    totalBytes,
    images,
    imageCount,
    fonts,
    fontCount,
    signatures,
    signatureCount,
    contentStreams,
    metadata,
    other: Math.max(0, totalBytes - categorized),
  }
}

function isFontStream(subtype: unknown, type: unknown): boolean {
  return (
    type === PDFName.of('Font') ||
    type === PDFName.of('FontDescriptor') ||
    subtype === PDFName.of('CIDFontType0C') ||
    subtype === PDFName.of('CIDFontType2') ||
    subtype === PDFName.of('Type1C') ||
    subtype === PDFName.of('OpenType')
  )
}

function emptyBreakdown(totalBytes: number): StructureBreakdown {
  return {
    totalBytes,
    images: 0,
    imageCount: 0,
    fonts: 0,
    fontCount: 0,
    signatures: 0,
    signatureCount: 0,
    contentStreams: 0,
    metadata: 0,
    other: totalBytes,
  }
}

/* ===========================================================
 * Low-level helpers
 * =========================================================== */

/** Copy into a fresh ArrayBuffer to satisfy strict TS Blob type narrowing. */
function copyBuffer(src: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(src.byteLength)
  new Uint8Array(ab).set(src)
  return ab
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = width
  c.height = height
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, width, height)
  return c
}

function clampDimensions(width: number, height: number, maxPx: number): [number, number] {
  if (maxPx <= 0 || (width <= maxPx && height <= maxPx)) return [width, height]
  const scale = Math.min(maxPx / width, maxPx / height)
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))]
}

function drawPixelsScaled(pixels: ImageData, targetW: number, targetH: number): HTMLCanvasElement {
  const dest = makeCanvas(targetW, targetH)
  const ctx = dest.getContext('2d')!
  if (targetW === pixels.width && targetH === pixels.height) {
    ctx.putImageData(pixels, 0, 0)
    return dest
  }
  // Need a source canvas to draw a scaled bitmap from
  const src = makeCanvas(pixels.width, pixels.height)
  src.getContext('2d')!.putImageData(pixels, 0, 0)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(src, 0, 0, targetW, targetH)
  return dest
}

async function canvasToJpegArrayBuffer(canvas: HTMLCanvasElement, quality: number): Promise<ArrayBuffer> {
  const blob: Blob = await new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('canvas.toBlob failed'))),
      'image/jpeg',
      quality,
    ),
  )
  return await blob.arrayBuffer()
}

function numberOf(dict: PDFDict, key: string): number | undefined {
  const v = dict.lookup(PDFName.of(key))
  return v instanceof PDFNumber ? v.asNumber() : undefined
}
