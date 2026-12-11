import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

export type MediaTags = Record<string, unknown>
const locationTag = /(?:gps|latitude|longitude|location|geotag|^(?:City|Country|Province|State|SubLocation)$)/i
export const isLocationTag = (key: string) => locationTag.test(key.split(':').pop()!)
export const tagValue = (tags: MediaTags, name: string) => Object.entries(tags).find(([key]) => key.endsWith(':' + name))?.[1]
export const cleanableTypes = new Set(['JPEG', 'PNG', 'HEIC', 'HEIF'])
const displayTag = /:(?:Gamma|SRGBRendering|WhitePoint[XY]|(?:Red|Green|Blue)[XY]|ColorPrimaries|TransferCharacteristics|MatrixCoefficients|VideoFullRangeFlag|BackgroundColor|SignificantBits|PixelAspectRatio|PixelUnits|PixelsPerUnit[XY])$/
const exifDisplayTags = ['ColorSpace', 'InteropIndex', 'Gamma', 'WhitePoint', 'PrimaryChromaticities', 'YCbCrCoefficients', 'ReferenceBlackWhite', 'TransferFunction', 'YCbCrPositioning']
const displayMetadata = (tags: MediaTags) => Object.fromEntries(Object.entries(tags).filter(([key]) => key.startsWith('ICC') || displayTag.test(key) || exifDisplayTags.includes(key.split(':').pop()!)).sort(([a], [b]) => a.localeCompare(b)))

/** 只启动随应用分发的 ExifTool；关闭用户配置加载，不执行 shell 或插件传来的命令。 */
export function exifToolCommand(platform = process.platform): { file: string; prefix: string[] } {
  if (platform !== 'darwin' && platform !== 'win32') throw new Error('Media metadata processing is not supported on this platform')
  let vendor: unknown
  try { vendor = platform === 'win32' ? require('exiftool-vendored.exe') : require('exiftool-vendored.pl') }
  catch { throw new Error('Media processing component is missing; reinstall the client') }
  if (typeof vendor !== 'string') throw new Error('Media processing component is missing; reinstall the client')
  const executable = vendor.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  return platform === 'win32' ? { file: executable, prefix: [] } : { file: '/usr/bin/perl', prefix: [executable] }
}

export interface ExifToolRunOptions {
  /**
   * 退出码为 0 且 stderr 每一行都是 `Warning:` 时视为成功（警告写入日志）。
   * 只用于随后会重新读取并严格校验输出文件的写入步骤；任何 `Error:` 行或非零退出码仍然失败。
   */
  allowWarnings?: boolean
}

/** 拆分 ExifTool 的 stderr：返回非警告行（为空表示只有警告）。 */
export function exifToolFatalLines(stderr: string): string[] {
  return stderr.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^Warning:/.test(line))
}

export async function runExifTool(args: string[], signal: AbortSignal, options: ExifToolRunOptions = {}): Promise<string> {
  signal.throwIfAborted()
  if (args.some(arg => arg.includes('\0'))) throw new Error('Media processing arguments contain null bytes')
  const useArgumentStream = process.platform === 'win32'
  if (useArgumentStream && args.some(arg => !arg || /^[#\s]|[\r\n]/.test(arg))) throw new Error('Media processing arguments do not match line-delimited argument format')
  // ExifTool 的 JSON 不依赖系统语言；固定为所有平台支持的 C locale，避免 Perl 继承无效 locale 后报错。
  const command = exifToolCommand(), env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LC_CTYPE: 'C', LANG: 'C' }
  for (const key of Object.keys(env)) if (/^(?:PERL|EXIFTOOL)/i.test(key)) delete env[key]
  // Windows 启动器的命令行会经系统代码页转换；使用官方 UTF-8 参数流，换行等结构字符已在启动前拒绝。
  const parameters = useArgumentStream ? ['-@', '-'] : args
  return new Promise((resolve, reject) => {
    let stdinError: Error | undefined
    // 由 execFile 回调在进程退出并收齐输出后统一收口，避免与 child.once('close') 发生竞态。
    const child = execFile(command.file, [...command.prefix, '-config', '', '-charset', 'filename=UTF8', ...parameters], {
      shell: false, windowsHide: true, timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, env, signal
    }, (error, stdout, stderr) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error('Media processing cancelled'))
        return
      }
      if (error) {
        reject(error)
        return
      }
      if (stderr.trim()) {
        if (!options.allowWarnings || exifToolFatalLines(stderr).length > 0) {
          reject(new Error(stderr.trim()))
          return
        }
        console.warn('[MediaMetadata] ExifTool 警告（输出将重新校验）:', stderr.trim())
      }
      if (stdinError) {
        reject(stdinError)
        return
      }
      resolve(stdout)
    })
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      // 子进程提前退出时写入参数流可能触发 EPIPE/EOF，忽略之且绝不覆盖进程退出码错误
      if (error.code !== 'EPIPE' && error.code !== 'EOF') {
        stdinError ??= error
      }
    })
    child.stdin?.end(useArgumentStream ? args.join('\n') + '\n' : undefined, 'utf8')
  })
}

export async function readMediaTags(file: string, signal: AbortSignal): Promise<MediaTags> {
  const text = await runExifTool(['-j', '-G1:4', '-s', '-n', '-a', '-struct', '-all', '-ImageDataHash', '-api', 'ImageHashType=SHA256', file], signal)
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed) || parsed.length !== 1 || !parsed[0] || typeof parsed[0] !== 'object') throw new Error('Failed to parse media metadata')
  const tags = parsed[0] as MediaTags
  const errors = Object.entries(tags).filter(([key]) => /:(?:Warning|Error)$/.test(key))
  if (errors.length) throw new Error('Media metadata parsing failed: ' + errors.map(([, value]) => String(value)).join('; '))
  if (typeof tagValue(tags, 'FileType') !== 'string') throw new Error('Unrecognized file format')
  return tags
}

export function summarizeMedia(tags: MediaTags) {
  const type = String(tagValue(tags, 'FileType'))
  const entries = Object.entries(tags).filter(([key]) => !/^(?:SourceFile$|System:|ExifTool:)/.test(key) && !key.endsWith(':ImageDataHash'))
  return {
    type, canClean: cleanableTypes.has(type), hasLocation: entries.some(([key]) => isLocationTag(key)),
    fields: entries.slice(0, 400).map(([key, value]) => ({ key, value: (typeof value === 'object' ? JSON.stringify(value) : String(value)).slice(0, 2000) }))
  }
}

/** 定位模式同时丢弃可包含位置副本的 XMP/IPTC/厂商注记，保留标准 EXIF 拍摄参数。 */
export async function cleanMediaCopy(file: string, mode: 'location' | 'metadata', before: MediaTags, signal: AbortSignal): Promise<Buffer> {
  const type = String(tagValue(before, 'FileType'))
  if (!cleanableTypes.has(type)) throw new Error('Only JPEG, PNG, and HEIC photos can be cleaned; audio and video files are inspect-only')
  const hash = tagValue(before, 'ImageDataHash')
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) throw new Error('Unable to verify image data hash; processing aborted')
  const inExif = (tag: string) => Object.keys(before).some(key => /^(?:IFD\d|ExifIFD|InteropIFD):/.test(key) && key.endsWith(':' + tag))
  // 新建 EXIF 目录会自动补 YCbCrPositioning 等默认值；原图没有的声明也不新增。
  const copyTags = exifDisplayTags.filter(inExif).map(tag => '-EXIF:' + tag)
  const clearTags = exifDisplayTags.filter(tag => !inExif(tag)).map(tag => '-EXIF:' + tag + '=')
  // 只回写原图确有的方向；截图、PNG 等没有 Orientation 时复制它会让 ExifTool 报“No writable tags set”。
  if (tagValue(before, 'Orientation') !== undefined) copyTags.unshift('-Orientation')
  const remove = mode === 'location'
    ? ['-GPS:all=', '-GPS*=', '-XMP:all=', '-IPTC:all=', '-MakerNotes:all=', '-Photoshop:all=', '-Location*=', '-Trailer:all=']
    // 按组移除拍摄信息，不能用 -all=：PNG 的 gAMA/sRGB 等也会被它删除。
    : ['-EXIF:all=', '-XMP:all=', '-IPTC:all=', '-MakerNotes:all=', '-Photoshop:all=', '-Comment=', '-Trailer:all=', ...(copyTags.length ? ['-tagsFromFile', '@', ...copyTags] : []), ...clearTags]
  // 写入警告不直接判失败：下方重新读取并逐项校验图像数据、方向、色彩与残留标签，任何不符都会中止保存。
  await runExifTool(['-overwrite_original', ...remove, file], signal, { allowWarnings: true })
  const after = await readMediaTags(file, signal)
  for (const key of ['FileType', 'ImageDataHash', 'ImageWidth', 'ImageHeight', 'Orientation', 'ProfileID']) {
    if (JSON.stringify(tagValue(before, key)) !== JSON.stringify(tagValue(after, key))) throw new Error('Image content or display parameters changed unexpectedly; save aborted')
  }
  if (JSON.stringify(displayMetadata(before)) !== JSON.stringify(displayMetadata(after))) throw new Error('Color interpretation metadata changed unexpectedly; save aborted')
  if (Object.keys(after).some(isLocationTag)) throw new Error('Location tags were still detected after cleaning; save aborted')
  if (mode === 'metadata' && Object.keys(after).some(key => /^(?:XMP|IPTC|GPS|MakerNotes|Photoshop)(?:[-:]|$)/i.test(key))) throw new Error('Target metadata was still detected after cleaning; save aborted')
  if (mode === 'metadata' && Object.keys(after).some(key => !key.startsWith('System:') && /:(?:Make|Model|.*SerialNumber|OwnerName|Artist|Creator|Author|Copyright|DateTimeOriginal|CreateDate|ModifyDate|LensMake|LensModel|UserComment|Comment|Description)$/.test(key))) throw new Error('Camera or author metadata was still detected after cleaning; save aborted')
  const stat = await fs.stat(file)
  if (!stat.isFile() || stat.size < 1 || stat.size > 16 * 1024 * 1024) throw new Error('Invalid cleaned media file size')
  return fs.readFile(file)
}

export function outputMatchesType(output: string, type: string) {
  const ext = path.extname(output).toLowerCase()
  return type === 'JPEG' ? ['.jpg', '.jpeg'].includes(ext) : type === 'PNG' ? ext === '.png' : ['.heic', '.heif'].includes(ext)
}
