/**
 * Ships the licence texts of everything in the build next to the app:
 *
 *   LICENSE.txt               this project's own licence (AGPL-3.0-or-later)
 *   THIRD-PARTY-LICENSES.txt  every npm package whose code or files end up in
 *                             dist/, each with the licence file it publishes
 *
 * Packages are read off the finished bundle, so a new dependency is picked up
 * without touching this file. A package that ships no licence file fails the
 * build until licenses/<name>.txt supplies the text ("/" in a scoped name
 * becomes "__").
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

const PROJECT = 'PDF Toolkit'
const SOURCE_URL = 'https://github.com/mjk0531/PDF_Tool'

/**
 * Prebuilt packages that carry their dependencies inside their own dist file
 * instead of importing them, so those modules never show up in the bundle.
 * docx/dist/index.mjs has no imports at all.
 */
const INLINED: Record<string, string[]> = {
  docx: ['hash.js', 'inherits', 'jszip', 'minimalistic-assert', 'nanoid', 'sax', 'xml', 'xml-js'],
}

/** Build tools whose own code is compiled into the stylesheet (never a JS module). */
const IN_CSS = ['tailwindcss'] // preflight base styles

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([.-].*)?$/i
const RULE = '-'.repeat(80)

interface Entry {
  name: string
  version: string
  license: string
  url: string
  note?: string
  texts: string[]
}

/** Root folder of the npm package a file belongs to, or null for project files. */
function packageRoot(file: string): string | null {
  const p = file.replace(/\\/g, '/')
  const at = p.lastIndexOf('/node_modules/')
  if (at < 0) return null
  const rest = p.slice(at + '/node_modules/'.length).split('/')
  return p.slice(0, at) + '/node_modules/' + rest.slice(0, rest[0].startsWith('@') ? 2 : 1).join('/')
}

/** Node-style lookup of an installed package, starting from another package's folder. */
function resolveFrom(dir: string, name: string): string | null {
  for (let d = dir; ; d = path.dirname(d)) {
    const candidate = path.join(d, 'node_modules', name)
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
    if (path.dirname(d) === d) return null
  }
}

function readText(file: string): string {
  const text = fs.readFileSync(file, 'utf8')
  return (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n').trimEnd()
}

/** The package's own licence files (top level, then dist/), else the project's override. */
function licenseTexts(dir: string, name: string, root: string): string[] {
  for (const sub of ['', 'dist']) {
    const d = path.join(dir, sub)
    if (!fs.existsSync(d)) continue
    const files = fs
      .readdirSync(d)
      .filter((f) => LICENSE_FILE.test(f) && fs.statSync(path.join(d, f)).isFile())
      .sort()
    if (files.length) return files.map((f) => readText(path.join(d, f)))
  }
  const own = path.join(root, 'licenses', name.replace('/', '__') + '.txt')
  return fs.existsSync(own) ? [readText(own)] : []
}

function repoUrl(pkg: { homepage?: string; repository?: string | { url?: string } }): string {
  const raw = pkg.homepage ?? (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url) ?? ''
  const url = raw
    .replace(/^git\+/, '')
    .replace(/^(git|ssh):\/\/(git@)?/, 'https://')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\.git$/, '')
  // npm shorthand: "owner/repo" or "github:owner/repo"
  const short = url.match(/^(?:github:)?([\w.-]+\/[\w.-]+)$/)
  return short ? `https://github.com/${short[1]}` : url
}

export function licenses(): Plugin {
  let root = process.cwd()
  return {
    name: 'pdf-tool:licenses',
    apply: 'build',
    configResolved(config) {
      root = config.root
    },
    generateBundle(_options, bundle) {
      const dirs = new Map<string, string | undefined>() // package folder -> note ("inside docx")
      const add = (dir: string | null, note?: string) => {
        if (dir && !dirs.has(dir.replace(/\\/g, '/'))) dirs.set(dir.replace(/\\/g, '/'), note)
      }
      const addFile = (file: string) => add(packageRoot(path.resolve(root, file.replace(/^\0/, '').split('?')[0])))
      let css = false
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk') {
          for (const [id, mod] of Object.entries(file.modules)) if (mod.renderedLength > 0) addFile(id)
        } else {
          for (const name of file.originalFileNames ?? []) addFile(name)
          css ||= file.fileName.endsWith('.css')
        }
      }

      const readPkg = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      for (const dir of [...dirs.keys()]) {
        const host = readPkg(dir).name as string
        for (const dep of INLINED[host] ?? []) {
          const found = resolveFrom(dir, dep)
          if (!found) this.error(`licenses: ${dep} (inlined in ${host}) is not installed`)
          add(found, `inside ${host}`)
        }
      }
      for (const name of css ? IN_CSS : []) {
        const found = resolveFrom(root, name)
        if (!found) this.error(`licenses: ${name} is not installed`)
        add(found, 'base styles in the CSS')
      }

      const entries = new Map<string, Entry>()
      for (const [dir, note] of dirs) {
        const pkg = readPkg(dir)
        const key = `${pkg.name}@${pkg.version}`
        if (entries.has(key)) continue
        const texts = licenseTexts(dir, pkg.name, root)
        if (!texts.length) {
          this.error(`licenses: ${key} ships no licence file; add licenses/${pkg.name.replace('/', '__')}.txt`)
        }
        entries.set(key, {
          name: pkg.name,
          version: pkg.version,
          license: typeof pkg.license === 'string' ? pkg.license : 'see below',
          url: repoUrl(pkg),
          note,
          texts,
        })
      }

      const list = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
      const width = Math.max(...list.map((e) => `${e.name} ${e.version}`.length)) + 2
      const out = [
        `${PROJECT} - third-party software`,
        '',
        `${PROJECT} is free software under the GNU Affero General Public License,`,
        'version 3 or later; see LICENSE.txt.',
        `Source code: ${SOURCE_URL}`,
        '',
        'This build contains the npm packages below, each followed by the licence',
        'file it publishes. Packages marked "inside X" are not imported directly;',
        "they are bundled within X's own prebuilt file. Tailwind CSS is a build",
        'tool; its base styles (preflight) are compiled into the stylesheet.',
        '',
        ...list.map((e) => `  ${`${e.name} ${e.version}`.padEnd(width)}${e.license}${e.note ? `  (${e.note})` : ''}`),
        '',
        'OCR downloads its worker, the Tesseract engine (tesseract.js-core,',
        'Apache-2.0) and language data from cdn.jsdelivr.net at run time; they are',
        'not part of this build.',
        '',
      ]
      for (const e of list) {
        out.push(RULE, `${e.name} ${e.version} - ${e.license}${e.note ? ` (${e.note})` : ''}`)
        if (e.url) out.push(e.url)
        out.push(RULE, '', e.texts.join(`\n\n${'- '.repeat(20).trimEnd()}\n\n`), '', '')
      }

      const own = path.join(root, 'LICENSE')
      if (!fs.existsSync(own)) this.error('licenses: the project LICENSE file is missing')
      this.emitFile({ type: 'asset', fileName: 'LICENSE.txt', source: readText(own) + '\n' })
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-LICENSES.txt', source: out.join('\n').trimEnd() + '\n' })
    },
  }
}
