/**
 * Preferences that outlive a login: one dotenv-style `settings.env` in the filecoin-pin data
 * directory, beside `session.env`, so `logout` and `login --fresh` leave them alone (#812).
 *
 * The only one so far is `UPLOADS=private` (`login --private-uploads`, #825): every `add` is
 * private unless `--public` says otherwise. `FILECOIN_PIN_UPLOADS` overrides the file, so a CI job
 * can set it without a login. Both are read fail-closed: an unreadable file, a line that does not
 * parse, an unknown key or an unknown value stops the command rather than letting an upload go public.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'
import { getDataDirectory } from '../config.js'

export const SETTINGS_FILE_NAME = 'settings.env'
export const UPLOADS_ENV = 'FILECOIN_PIN_UPLOADS'

/** Absolute path of the settings file. */
export function getSettingsFilePath(dataDir: string = getDataDirectory()): string {
  return join(dataDir, SETTINGS_FILE_NAME)
}

/** Keys the file may hold. Anything else is a typo, refused rather than read as unset. */
const KNOWN_KEYS = new Set(['UPLOADS'])

/** `KEY=…` (optionally after `export`), capturing the key. Blank lines and `#` comments are skipped before this. */
const ENTRY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/

/** The file's text; empty when there is no file. Throws when it exists but cannot be read. */
function readText(path: string): string {
  if (!existsSync(path)) return ''
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(
      `Cannot read ${path} (${error instanceof Error ? error.message : String(error)}): fix or remove it, or set ${UPLOADS_ENV}`
    )
  }
}

/** Whether a line holds no entry: blank or a `#` comment. */
function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim()
  return trimmed === '' || trimmed.startsWith('#')
}

/**
 * The file's entries; empty when there is no file. Throws when it cannot be read, or holds a line that
 * is not `KEY=value` or a key other than {@link KNOWN_KEYS}.
 */
function readSettings(path: string): Record<string, string> {
  const text = readText(path)
  try {
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (isBlankOrComment(line)) continue
      const key = ENTRY.exec(line)?.[1]
      if (key === undefined) throw new Error(`line ${index + 1} is not KEY=value`)
      if (!KNOWN_KEYS.has(key)) throw new Error(`line ${index + 1} has unknown key ${key}`)
    }
    return { ...parseEnv(text) } as Record<string, string>
  } catch (error) {
    throw new Error(
      `Cannot read ${path} (${error instanceof Error ? error.message : String(error)}): fix or remove it, or set ${UPLOADS_ENV}`
    )
  }
}

/** `private` → true, `public` → false; anything else is refused, naming where it came from. */
function uploadsValue(value: string, source: string): boolean {
  if (value === 'private') return true
  if (value === 'public') return false
  throw new Error(`${source} is "${value}": use private or public`)
}

/**
 * Whether uploads are private unless a flag says otherwise: `FILECOIN_PIN_UPLOADS`, else the
 * settings file's `UPLOADS`, else false.
 *
 * @throws When the variable or the file holds another value, or the file cannot be read.
 */
export function privateUploadsByDefault(
  path: string = getSettingsFilePath(),
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const fromEnv = env[UPLOADS_ENV]
  if (fromEnv !== undefined && fromEnv !== '') return uploadsValue(fromEnv, UPLOADS_ENV)
  const fromFile = readSettings(path).UPLOADS
  return fromFile === undefined ? false : uploadsValue(fromFile, `UPLOADS in ${path}`)
}

/**
 * Save the setting (true writes `UPLOADS=private`, false removes it). Every other line, comments
 * included, is kept as written. The file is removed once it holds nothing but blank lines.
 */
export function writePrivateUploads(on: boolean, path: string = getSettingsFilePath()): void {
  readSettings(path) // refuses a file it could not read back
  const kept = readText(path)
    .split(/\r?\n/)
    .filter((line) => isBlankOrComment(line) || ENTRY.exec(line)?.[1] !== 'UPLOADS')
  while (kept.length > 0 && kept.at(-1)?.trim() === '') kept.pop()
  const lines = on ? [...kept, 'UPLOADS=private'] : kept
  if (lines.every((line) => line.trim() === '')) {
    rmSync(path, { force: true })
    return
  }
  mkdirSync(dirname(path), { recursive: true })
  // Written aside and renamed, so a reader never sees half a file.
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${lines.join('\n')}\n`)
  renameSync(tmp, path)
}
