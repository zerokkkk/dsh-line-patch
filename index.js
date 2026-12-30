/**
 * Line-numbered patch tool pair (line_patch_preview / line_patch_apply): a
 * token-efficient replacement for the built-in context-matching apply_patch
 * tool, following the retired file-patch skill's preview-then-apply discipline.
 *
 * Phase 1 — line_patch_preview(input): validates the whole patch (syntax,
 * existence, ranges, overlaps), renders a per-hunk preview in the file-patch
 * skill's Preview Format (truncated context lines, full +/- lines, <head>/
 * <tail> markers), allocates a 4-character id, and stores the preview text,
 * the patch text, and per-file SHA-256 snapshots under the system temp folder
 * (<tmpdir>/dsh-line-patch/<id>/). Nothing is written to the workspace.
 *
 * Phase 2 — line_patch_apply(id): reads the stored patch by id, re-verifies
 * every target file is byte-identical to its preview-time snapshot (a stale
 * id is refused with no write at all), then commits in patch order (first
 * failure stops, no rollback) and returns a result-time diff card: context
 * hunks via the `diff` package when resolvable, whole-file diffs otherwise.
 * The artifact is consumed whatever the apply outcome: a successful commit
 * no longer needs it, and keeping a failed apply's preview assumed the agent
 * would fetch the stored files back. Previews never applied are swept once
 * they age past 24 hours.
 *
 * Hunks address ORIGINAL file lines by number (@@ start,end), so deleting or
 * replacing a long region costs two numbers instead of the removed lines.
 * The patch dialect follows the retired file-patch skill, extended with
 * Delete File sections. Each commit takes its guard from the fs/write-intent /
 * fs/delete-intent policy slot and carries the resolved per-call sandbox
 * policy to the filesystem, matching the built-in tool-fs mutations (minus
 * escalation fields).
 *
 * Intentional v1 limitations: UTF-8 only; local execution host only; no
 * sandbox escalation fields; no Move to; stale detection is strict (any
 * change to a target file since preview refuses the apply, even outside the
 * hunk regions).
 * @module @local/dsh-line-patch
 */
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { createHash, randomInt } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'line-patch'

/** Services required by the line-patch tools. */
export const inject = ['tools', 'fs', 'systemPrompt', 'workingDirectory']

const EOL_RE = /\r\n|\n|\r/

/** Context lines in a preview are truncated to this many characters (file-patch skill parity). */
const PREVIEW_CONTEXT_CHARS = 20

/** Root of the preview artifacts under the system temp folder. */
const TEMP_ROOT = nodePath.join(tmpdir(), 'dsh-line-patch')

/** Alphabet for preview ids (4 characters, base62). */
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

function fail(message) {
  throw new ToolArgsError([message])
}

/**
 * Parse the model's patch text into ordered file sections.
 * @param input - raw patch text.
 * @returns sections in patch order: update {path, hunks}, create {path, lines}, delete {path}.
 */
function parsePatch(input) {
  const text = input.replace(/^\uFEFF/, '')
  const lines = text.split(EOL_RE)
  if (lines.length === 0 || lines[0].trim() !== '*** Begin Patch' || lines[lines.length - 1].trim() !== '*** End Patch') {
    fail("patch must start with '*** Begin Patch' and end with '*** End Patch'")
  }
  const sections = []
  let current = null
  let hunk = null
  for (const line of lines.slice(1, -1)) {
    if (line.startsWith('*** Update File:')) {
      const path = line.slice('*** Update File:'.length).trim()
      if (path.length === 0) fail("missing path after '*** Update File:'")
      current = { kind: 'update', path, hunks: [] }
      sections.push(current)
      hunk = null
    } else if (line.startsWith('*** Create File:')) {
      const path = line.slice('*** Create File:'.length).trim()
      if (path.length === 0) fail("missing path after '*** Create File:'")
      current = { kind: 'create', path, lines: [] }
      sections.push(current)
      hunk = null
    } else if (line.startsWith('*** Delete File:')) {
      const path = line.slice('*** Delete File:'.length).trim()
      if (path.length === 0) fail("missing path after '*** Delete File:'")
      current = { kind: 'delete', path }
      sections.push(current)
      hunk = null
    } else if (line.startsWith('*** Move to:')) {
      fail("'*** Move to:' is not supported by line_patch; move the file with the shell and patch it in place")
    } else if (line.startsWith('@@ ')) {
      if (current === null || current.kind !== 'update') {
        fail(`hunk appears outside an Update File section: ${JSON.stringify(line)}`)
      }
      const parts = line.slice(3).split(',')
      const start = Number(parts[0])
      if (!Number.isInteger(start) || start < 1) {
        fail(`bad hunk header: ${JSON.stringify(line)}; start must be an integer >= 1`)
      }
      const insertion = parts.length === 1
      const end = insertion ? 0 : Number(parts[1])
      if (!insertion && (!Number.isInteger(end) || end < start)) {
        fail(`bad hunk header: ${JSON.stringify(line)}; end must be an integer >= start, or omit it for an insertion`)
      }
      hunk = { start, end, newLines: [] }
      current.hunks.push(hunk)
    } else if (line.startsWith('+')) {
      if (current === null) fail("'+' line appears before any file section")
      else if (current.kind === 'create') current.lines.push(line.slice(1))
      else if (current.kind === 'delete') fail("'+' line appears in a Delete File section")
      else if (hunk === null) fail(`'+' line appears outside a hunk: ${JSON.stringify(line)}`)
      else hunk.newLines.push(line.slice(1))
    } else if (line.trim().length === 0) {
      // A blank line inside the patch body is ignored.
    } else {
      fail(`unrecognized patch line: ${JSON.stringify(line)}`)
    }
  }
  if (sections.length === 0) fail('patch contains no file section')
  for (const section of sections) {
    if (section.kind === 'update' && section.hunks.length === 0) {
      fail(`Update File ${JSON.stringify(section.path)} has no hunks`)
    }
  }
  return sections
}

/**
 * Detect a file's dominant line-ending style by majority vote.
 * @param text - raw file text.
 * @returns the majority EOL sequence.
 */
function detectEol(text) {
  const crlf = text.split('\r\n').length - 1
  const lf = text.split('\n').length - 1 - crlf
  const cr = text.split('\r').length - 1 - crlf
  if (crlf >= lf && crlf >= cr) return '\r\n'
  if (lf >= cr) return '\n'
  return '\r'
}

/**
 * Split text into lines, remembering whether the text ends with a newline.
 * @param text - raw file text.
 * @returns lines without their EOLs and the trailing-newline flag.
 */
function splitLines(text) {
  if (text.length === 0) return { lines: [], trailing: false }
  const parts = text.split(EOL_RE)
  const trailing = parts[parts.length - 1] === ''
  return { lines: trailing ? parts.slice(0, -1) : parts, trailing }
}

/**
 * Rejoin lines with the file's line ending and trailing-newline flag.
 * @param lines - lines without EOLs.
 * @param eol - the file's EOL sequence.
 * @param trailing - whether the original text ended with a newline.
 * @returns the rejoined text.
 */
function joinLines(lines, eol, trailing) {
  return lines.join(eol) + (trailing ? eol : '')
}

/**
 * Apply one file's hunks to its original lines; all numbering refers to the
 * ORIGINAL file. Removed ranges must not overlap; out-of-range numbers fail.
 * @param lines - original file lines.
 * @param hunks - parsed hunks {start, end, newLines}.
 * @param displayPath - path used in diagnostics.
 * @returns the new line list.
 */
function applyHunks(lines, hunks, displayPath) {
  const total = lines.length
  const removed = []
  const replaced = new Map()
  const inserts = new Map()
  for (const hunk of hunks) {
    const { start, end, newLines } = hunk
    if (end > 0) {
      if (end > total) fail(`hunk ${start}..${end} out of range for ${displayPath} (file has ${total} lines)`)
      removed.push([start, end])
      replaced.set(start, newLines)
    } else {
      if (start > total + 1) fail(`insertion at line ${start} out of range for ${displayPath} (file has ${total} lines)`)
      const list = inserts.get(start)
      if (list === undefined) inserts.set(start, [newLines])
      else list.push(newLines)
    }
  }
  removed.sort((a, b) => a[0] - b[0])
  for (let i = 0; i + 1 < removed.length; i++) {
    const firstEnd = removed[i][1]
    const secondStart = removed[i + 1][0]
    if (firstEnd >= secondStart) {
      fail(`overlapping removed ranges in ${displayPath}: ${removed[i][0]}-${firstEnd} and ${secondStart}-${removed[i + 1][1]}`)
    }
  }
  const removedSet = new Set()
  for (const [start, end] of removed) {
    for (let n = start; n <= end; n++) removedSet.add(n)
  }
  const result = []
  for (let position = 1; position <= total + 1; position++) {
    const inserted = inserts.get(position)
    if (inserted !== undefined) {
      for (const group of inserted) result.push(...group)
    }
    if (position <= total) {
      if (replaced.has(position)) result.push(...replaced.get(position))
      else if (!removedSet.has(position)) result.push(lines[position - 1])
    }
  }
  return result
}

/**
 * Wrap a filesystem failure with the target's display path.
 * @param error - the caught error.
 * @param target - the resolved target, when known.
 * @returns an Error carrying path context, or the original error.
 */
function fsFailure(error, target) {
  if (error instanceof Error && typeof error.code === 'string') {
    const where = target !== null && typeof target === 'object' && typeof target.displayPath === 'string'
      ? target.displayPath
      : 'the target file'
    return new Error(`line_patch failed on ${where}: ${error.message}`)
  }
  return error
}

/** SHA-256 hex digest of a file text, used for preview snapshots. */
function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Truncate a preview context line the way the file-patch skill does. */
function truncContext(line) {
  return line.length > PREVIEW_CONTEXT_CHARS ? line.slice(0, PREVIEW_CONTEXT_CHARS) + '...' : line
}

/**
 * Preview one update section in the file-patch skill's Preview Format: per
 * hunk, up to two previous lines (truncated; <head> when the file starts at
 * the hunk), the + lines (full), the - lines (full), then up to two
 * following lines (truncated; <tail> when the file ends at the hunk); hunks
 * are separated by a blank line.
 * @param path - display path for the section header.
 * @param lines - original file lines.
 * @param hunks - parsed hunks.
 * @returns the preview text block.
 */
function previewUpdate(path, lines, hunks) {
  const total = lines.length
  const out = [`update ${path}`]
  hunks.forEach((hunk, idx) => {
    const { start, end, newLines } = hunk
    if (idx > 0) out.push('')
    if (start === 1) out.push('<head>')
    else {
      if (start > 2) out.push(truncContext(lines[start - 3]))
      out.push(truncContext(lines[start - 2]))
    }
    for (const nl of newLines) out.push(`+ ${nl}`)
    if (end > 0) {
      for (let i = start; i <= end; i++) out.push(`- ${lines[i - 1]}`)
    }
    // Context below the hunk: the line after a replaced range, or the line
    // an insertion goes before.
    const after = end > 0 ? end : start - 1
    let shown = 0
    for (let i = after; i < total && shown < 2; i++, shown++) out.push(truncContext(lines[i]))
    if (shown === 0) out.push('<tail>')
  })
  return out.join('\n')
}

/**
 * Preview a create section: a `create <path>` header plus every new line as a
 * full `+ ` line (file-patch skill parity).
 * @param path - display path.
 * @param lines - the new file lines.
 * @returns the preview text block.
 */
function previewCreate(path, lines) {
  return [`create ${path}`, ...lines.map(line => `+ ${line}`)].join('\n')
}

/**
 * Preview a delete section: a `delete <path>` header plus every original line
 * as a full `- ` line (the Delete File extension of the dialect).
 * @param path - display path.
 * @param lines - the original file lines.
 * @returns the preview text block.
 */
function previewDelete(path, lines) {
  return [`delete ${path}`, ...lines.map(line => `- ${line}`)].join('\n')
}

/** Preview artifacts older than this are swept away on the next allocation. */
const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Remove preview directories older than {@link PREVIEW_TTL_MS}, judged by
 * their state.json creation time and falling back to the directory mtime
 * when the state is missing or unreadable. Runs on every allocation so
 * abandoned previews cannot accumulate.
 */
async function sweepExpired() {
  let names
  try {
    names = await readdir(TEMP_ROOT)
  } catch {
    return
  }
  const cutoff = Date.now() - PREVIEW_TTL_MS
  for (const name of names) {
    const dir = nodePath.join(TEMP_ROOT, name)
    let age
    try {
      const state = JSON.parse(await readFile(nodePath.join(dir, 'state.json'), 'utf8'))
      age = Date.now() - Date.parse(state.created)
    } catch {
      age = NaN
    }
    if (!Number.isFinite(age)) {
      try {
        age = Date.now() - (await stat(dir)).mtimeMs
      } catch {
        continue
      }
    }
    if (age > PREVIEW_TTL_MS) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Allocate a unique 4-character preview id by atomically claiming its temp
 * directory (a non-recursive mkdir fails with EEXIST on collision).
 * @returns the fresh id.
 */
async function newId() {
  await mkdir(TEMP_ROOT, { recursive: true })
  await sweepExpired()
  for (let attempt = 0; attempt < 16; attempt++) {
    let id = ''
    for (let i = 0; i < 4; i++) id += ID_ALPHABET.charAt(randomInt(ID_ALPHABET.length))
    try {
      await mkdir(nodePath.join(TEMP_ROOT, id))
      return id
    } catch (error) {
      if (error === null || typeof error !== 'object' || error.code !== 'EEXIST') throw error
    }
  }
  throw new Error('line-patch: could not allocate a unique preview id')
}

let structuredPatchPromise
/**
 * Lazily resolve the `diff` package's structuredPatch (the same dependency
 * the built-in tool-fs uses for context hunks). Resolves to null when the
 * package is not resolvable from this plugin, so callers can degrade.
 * @returns a promise of structuredPatch or null.
 */
function loadStructuredPatch() {
  if (structuredPatchPromise === undefined) {
    structuredPatchPromise = import('diff')
      .then(module => module.structuredPatch)
      .catch(() => null)
  }
  return structuredPatchPromise
}

/**
 * Result-time diff entries for one applied file change: context hunks (3
 * lines, matching the built-in tools) when `diff` resolves; a whole-file
 * diff otherwise. A create (before === null) is always a whole-file diff.
 * @param path - canonical path stamped on the entries.
 * @param before - the file text before the change, or null for a create.
 * @param after - the file text after the change.
 * @returns FileDiff-shaped entries.
 */
async function computeFileDiffs(path, before, after) {
  if (before === null) return [{ path, oldText: null, newText: after }]
  const structuredPatch = await loadStructuredPatch()
  if (structuredPatch === null) return [{ path, oldText: before, newText: after }]
  const patch = structuredPatch('', '', before, after, undefined, undefined, { context: 3 })
  const diffs = []
  for (const hunk of patch.hunks) {
    const oldLines = []
    const newLines = []
    for (const line of hunk.lines) {
      // The no-newline marker annotates the patch, not the content.
      if (line.startsWith('\\')) continue
      const text = line.slice(1)
      if (line.startsWith('-')) oldLines.push(text)
      else if (line.startsWith('+')) newLines.push(text)
      else {
        oldLines.push(text)
        newLines.push(text)
      }
    }
    diffs.push({ path, oldText: oldLines.length > 0 ? oldLines.join('\n') : null, newText: newLines.join('\n') })
  }
  return diffs
}

const VERBS = { create: 'Created', update: 'Updated', delete: 'Deleted' }

function formatResult(results) {
  const body = results.map(result => `${VERBS[result.operation]} ${result.path}`).join('\n')
  return `${body}\n\n(${results.length} file${results.length === 1 ? '' : 's'} changed)`
}

/** Shared two-phase guidance; both tools declare it identically (one section). */
const GUIDANCE = {
  section: 'tool:line_patch',
  order: 'TOOL_APPLY_PATCH',
  text: 'Prefer line_patch over separate edit calls for changes across files or separated regions. '
    + 'Changes go through a two-phase preview and apply protocol: line_patch_preview validates the whole patch and returns a diff preview with a 4-character id without writing anything, then line_patch_apply writes the changes with that id and refuses the whole apply when a target file changed since the preview. '
    + 'Hunks address original line numbers (@@ start,end with + lines), so a long deletion costs two numbers instead of the removed lines; a + or - at the start of a line only marks an added or removed line, and a patch never contains - lines. Line numbers must come from a recent read, and batch every change to a file into one patch. '
    + 'Once applying starts, operations run in order, stop at the first failure, and are not rolled back, so re-read affected files before retrying when needed.',
  retirement: 'The apply_patch tool is no longer available. Its guidance no longer applies.',
}

/** The patch-format description shared by the preview tool's input parameter. */
const PATCH_INPUT_DESCRIPTION = 'Patch text: start with *** Begin Patch and end with *** End Patch. '
  + 'Use *** Create File: <path> followed by + lines forming the whole new content (the target must not exist; its parent directory must exist). '
  + 'Use *** Update File: <path> followed by one or more hunks. Delete/Replace: "@@ <start>,<end>" deletes original lines start..end (1-based, inclusive); + lines that follow replace the deleted lines. Insert: "@@ <start>" inserts the + lines before original line start. '
  + 'Use *** Delete File: <path> to delete a file. '
  + 'All line numbers refer to the original file as last read; multiple hunks per file are allowed and their removed ranges must not overlap. '
  + 'Relative paths resolve against the Session working directory; absolute paths are used as given. '
  + 'The whole patch is validated before anything is stored; the preview is only committed to disk by a later line_patch_apply call.'

/**
 * Commit one stored preview: re-verify every target against its
 * preview-time snapshot, write the prepared changes in patch order, and
 * return the result-time diff-card data. Artifact cleanup belongs to the
 * caller — line_patch_apply's execute wrapper consumes the preview
 * directory on every outcome.
 * @param ctx - plugin context.
 * @param sandboxPolicy - per-call sandbox policy service, or undefined.
 * @param id - the preview id, for diagnostics.
 * @param dir - the preview's temp directory.
 * @param exec - the tool execution frame.
 * @returns the committed result paths and diff-card entries.
 */
async function runStoredApply(ctx, sandboxPolicy, id, dir, exec) {
  let patchText
  let state
  try {
    patchText = await readFile(nodePath.join(dir, 'patch.txt'), 'utf8')
    state = JSON.parse(await readFile(nodePath.join(dir, 'state.json'), 'utf8'))
  } catch {
    fail(`no preview found for id ${JSON.stringify(id)}; run line_patch_preview first`)
  }
  const corrupted = `preview state for id ${JSON.stringify(id)} is corrupted; run line_patch_preview again`
  if (state === null || typeof state !== 'object' || !Array.isArray(state.sections)) fail(corrupted)
  const sections = parsePatch(patchText)
  if (sections.length !== state.sections.length) fail(corrupted)
  const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  const options = { ...(cwd === undefined ? {} : { cwd }), signal: exec.signal }
  const fs = ctx.fs
  // Resolve the per-call sandbox policy (session mode + workspace root)
  // before anything executes; undefined under an unsandboxed backend.
  const policy = sandboxPolicy === undefined
    ? undefined
    : sandboxPolicy.resolve({ ...exec.agent ? { session: exec.agent.session } : {} })

  // Re-verify every target against its preview-time snapshot before any
  // write; a stale id refuses the whole apply (strict: any change counts).
  const stale = []
  const prepared = []
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index]
    const saved = state.sections[index]
    if (saved === null || typeof saved !== 'object' || typeof saved.path !== 'string' || saved.kind !== section.kind) fail(corrupted)
    let target
    try {
      target = await fs.resolve(saved.path, options)
      const info = await fs.stat(target, exec.signal)
      if (section.kind === 'create') {
        if (info !== undefined && info !== null) stale.push(`${saved.display} (now exists)`)
        else prepared.push({ kind: 'create', target, path: section.path, content: joinLines(section.lines, '\n', section.lines.length > 0), before: null })
      } else if (section.kind === 'delete') {
        if (info === undefined || info === null) stale.push(`${saved.display} (now missing)`)
        else {
          const raw = await fs.readText(target, exec.signal)
          if (sha256(raw) !== saved.sha256) stale.push(saved.display)
          else prepared.push({ kind: 'delete', target, path: section.path })
        }
      } else {
        if (info === undefined || info === null) stale.push(`${saved.display} (now missing)`)
        else {
          const raw = await fs.readText(target, exec.signal)
          if (sha256(raw) !== saved.sha256) stale.push(saved.display)
          else {
            const eol = detectEol(raw)
            const { lines, trailing } = splitLines(raw)
            const updated = applyHunks(lines, section.hunks, section.path)
            prepared.push({ kind: 'update', target, path: section.path, content: joinLines(updated, eol, trailing), before: raw })
          }
        }
      }
    } catch (error) {
      throw fsFailure(error, target)
    }
  }
  if (stale.length > 0) {
    throw new Error(`line_patch_apply: preview ${id} is stale — ${stale.join(', ')} changed since the preview; nothing was written, run line_patch_preview again`)
  }

  // Commit in patch order; the first failure stops the rest without
  // rollback. Each mutation takes its policy guard from the fs intent
  // slot and carries the per-call sandbox policy, matching the built-in
  // tool-fs mutations.
  const results = []
  for (const item of prepared) {
    const { target } = item
    try {
      if (item.kind === 'delete') {
        const intent = await ctx.waterfall('fs/delete-intent', target, exec, () => undefined)
        const outcome = await fs.deleteFile(target, intent, exec.signal, policy)
        ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
        results.push({ path: fs.processPath(target), operation: 'delete', before: outcome.before ?? null, after: null })
      } else {
        const intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined)
        const outcome = await fs.writeText(target, item.content, intent, exec.signal, policy)
        ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
        results.push({ path: fs.processPath(target), operation: item.kind, before: item.before, after: item.content })
      }
    } catch (error) {
      throw fsFailure(error, target)
    }
  }

  // Result-time diff card data: context hunks per change (whole-file for
  // creates; the deleted text for deletes), from the applied texts.
  const diffs = []
  for (const result of results) {
    if (result.operation === 'delete') {
      if (result.before !== null && result.before !== undefined) {
        diffs.push({ path: result.path, oldText: result.before, newText: '' })
      }
    } else {
      diffs.push(...await computeFileDiffs(result.path, result.before ?? null, result.after))
    }
  }
  return {
    results: results.map(({ path, operation }) => ({ path, operation })),
    diffs,
  }
}

export function apply(ctx) {
  // Per-call sandbox policy resolution, mirroring @deepseek-ai/dsh-tool-fs's
  // FsSandboxController without escalation fields: a confining backend
  // (fs-sandbox) requires the policy service; an unsandboxed backend needs none.
  const confining = ctx.fs.sandboxMode !== undefined
  const sandboxPolicy = confining ? ctx.get('sandboxPolicy') : undefined
  if (confining && sandboxPolicy === undefined) {
    throw new Error('line-patch: the mounted filesystem confines but ctx.sandboxPolicy is missing')
  }

  ctx.tools.register(defineTool({
    name: 'line_patch_preview',
    guidance: GUIDANCE,
    description: 'Validate and preview a UTF-8 line-numbered patch without changing any file; the result carries a diff preview and a 4-character id for line_patch_apply.',
    parameters: {
      input: { type: 'string', required: true, description: PATCH_INPUT_DESCRIPTION },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true, description: 'The 4-character preview id; pass it to line_patch_apply to write the changes.' },
          preview: { type: 'string', required: true, description: 'The rendered diff preview text.' },
          files: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true, description: 'Display path as written in the patch.' },
                operation: { type: 'string', required: true, enum: ['create', 'update', 'delete'] },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.preview}\n\nPreview id: ${value.id}\nTo apply these changes: line_patch_apply(id="${value.id}")`,
      }],
    },
    host: 'bound',
    async execute(args, exec) {
      if (exec.host !== undefined) {
        throw new Error('line_patch_preview does not support exec-host calls yet; run it on the local host')
      }
      const input = typeof args.input === 'string' ? args.input : ''
      if (input.trim().length === 0) fail('input must be a non-empty patch text')
      const sections = parsePatch(input)
      const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const options = { ...(cwd === undefined ? {} : { cwd }), signal: exec.signal }
      const fs = ctx.fs
      // Validate every section and build the preview before storing anything.
      const snapshots = []
      const previewParts = []
      for (const section of sections) {
        let target
        try {
          target = await fs.resolve(section.path, options)
          const info = await fs.stat(target, exec.signal)
          if (section.kind === 'create') {
            if (info !== undefined && info !== null) fail(`target already exists (refusing to overwrite): ${section.path}`)
            previewParts.push(previewCreate(section.path, section.lines))
            snapshots.push({ display: section.path, path: fs.processPath(target), kind: 'create', sha256: null })
          } else if (section.kind === 'delete') {
            if (info === undefined || info === null) fail(`target not found: ${section.path}`)
            const raw = await fs.readText(target, exec.signal)
            previewParts.push(previewDelete(section.path, splitLines(raw).lines))
            snapshots.push({ display: section.path, path: fs.processPath(target), kind: 'delete', sha256: sha256(raw) })
          } else {
            if (info === undefined || info === null) fail(`target not found: ${section.path}`)
            const raw = await fs.readText(target, exec.signal)
            const { lines } = splitLines(raw)
            applyHunks(lines, section.hunks, section.path)
            previewParts.push(previewUpdate(section.path, lines, section.hunks))
            snapshots.push({ display: section.path, path: fs.processPath(target), kind: 'update', sha256: sha256(raw) })
          }
        } catch (error) {
          throw fsFailure(error, target)
        }
      }
      const preview = previewParts.join('\n\n')
      const id = await newId()
      const dir = nodePath.join(TEMP_ROOT, id)
      try {
        await writeFile(nodePath.join(dir, 'preview.txt'), preview, 'utf8')
        await writeFile(nodePath.join(dir, 'patch.txt'), input, 'utf8')
        await writeFile(nodePath.join(dir, 'state.json'),
          JSON.stringify({ version: 1, created: new Date().toISOString(), sections: snapshots }, null, 2), 'utf8')
      } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }
      return {
        id,
        preview,
        files: snapshots.map(snapshot => ({ path: snapshot.display, operation: snapshot.kind })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'line_patch_apply',
    guidance: GUIDANCE,
    description: 'Apply a patch previously previewed with line_patch_preview; every target file is re-verified byte-identical to its preview-time snapshot, and a changed file refuses the whole apply without writing anything.',
    parameters: {
      id: {
        type: 'string', required: true,
        description: 'The 4-character preview id returned by line_patch_preview.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true, description: 'Canonical absolute path in the filesystem execution world.' },
                operation: { type: 'string', required: true, enum: ['create', 'update', 'delete'] },
              },
            },
          },
          diffs: {
            type: 'array',
            required: true,
            description: 'Result-time diff entries for the diff card (context hunks, or whole-file diffs when diff is unavailable or for creates/deletes).',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                oldText: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                newText: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatResult(value.results) }],
      presentationMeta: (_args, value) => ({ diffs: value.diffs }),
    },
    host: 'bound',
    async execute(args, exec) {
      if (exec.host !== undefined) {
        throw new Error('line_patch_apply does not support exec-host calls yet; run it on the local host')
      }
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!/^[A-Za-z0-9]{4}$/.test(id)) fail('id must be the 4-character preview id returned by line_patch_preview')
      const dir = nodePath.join(TEMP_ROOT, id)
      try {
        return await runStoredApply(ctx, sandboxPolicy, id, dir, exec)
      } finally {
        // The artifact is consumed whatever the outcome: a successful commit
        // no longer needs it, and keeping a failed apply's preview assumed
        // the agent would fetch the stored files back, which the two-phase
        // protocol makes unnecessary.
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    },
    // Result-time diff card from the applied metadata; errors and malformed
    // replay metadata fall back to the generic result rendering.
    presentResult(_args, result) {
      if (result.isError) return undefined
      const meta = result.meta
      if (meta === null || typeof meta !== 'object' || !Array.isArray(meta.diffs) || meta.diffs.length === 0) return undefined
      return { card: 'diff', title: 'Apply patch', diffs: meta.diffs }
    },
  }))
}