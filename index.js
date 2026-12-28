/**
 * Line-based apply_patch: a token-efficient replacement for the built-in
 * context-matching apply_patch tool.
 *
 * Hunks address ORIGINAL file lines by number (@@ start,end), so deleting or
 * replacing a long region costs two numbers instead of the removed lines.
 * The patch dialect follows the retired file-patch skill, extended with
 * Delete File sections. The whole patch is validated (syntax, existence,
 * ranges, overlaps) before the first write; once committing, operations run
 * in patch order, stop at the first failure, and are not rolled back.
 *
 * Intentional v1 limitations: UTF-8 only; local execution host only; no
 * sandbox escalation fields; no Move to.
 * @module @local/dsh-line-patch
 */
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'line-patch'

/** Services required by the line-patch tool. */
export const inject = ['tools', 'fs', 'systemPrompt', 'workingDirectory']

const EOL_RE = /\r\n|\n|\r/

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
      fail("'*** Move to:' is not supported by this apply_patch; move the file with the shell and patch it in place")
    } else if (line.startsWith('@@ ')) {
      if (current === null || current.kind !== 'update') {
        fail(`hunk appears outside an Update File section: ${JSON.stringify(line)}`)
      }
      const parts = line.slice(3).split(',')
      const start = Number(parts[0])
      const end = parts.length > 1 ? Number(parts[1]) : 0
      if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || (end !== 0 && end < start)) {
        fail(`bad hunk header: ${JSON.stringify(line)}`)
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
    return new Error(`apply_patch failed on ${where}: ${error.message}`)
  }
  return error
}

const VERBS = { create: 'Created', update: 'Updated', delete: 'Deleted' }

function formatResult(results) {
  const body = results.map(result => `${VERBS[result.operation]} ${result.path}`).join('\n')
  return `${body}\n\n(${results.length} file${results.length === 1 ? '' : 's'} changed)`
}

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'apply_patch',
    guidance: {
      order: 'TOOL_APPLY_PATCH',
      text: 'Prefer apply_patch over separate edit calls for changes across files or separated regions. Hunks address original line numbers (@@ start,end with + lines), so long deletions cost two numbers instead of the removed lines. Line numbers must come from a recent read; batch every change to a file into one patch.',
      retirement: 'The apply_patch tool is no longer available. Its guidance no longer applies.',
    },
    description: 'Create, update, or delete UTF-8 text files with one patch whose hunks address original line numbers; prefer it over multiple edit calls when a change spans several files or separated regions.',
    parameters: {
      input: {
        type: 'string', required: true,
        description: 'Patch text: start with *** Begin Patch and end with *** End Patch. '
          + 'Use *** Create File: <path> followed by + lines forming the whole new content (the target must not exist; its parent directory must exist). '
          + 'Use *** Update File: <path> followed by one or more hunks: "@@ <start>,<end>" replaces or deletes original lines start..end (1-based, inclusive) with the + lines that follow; "@@ <start>,0" or "@@ <start>" inserts the + lines before original line start; a range with no + lines deletes it. '
          + 'Use *** Delete File: <path> to delete a file. '
          + 'All line numbers refer to the original file as last read; multiple hunks per file are allowed and their removed ranges must not overlap. '
          + 'Paths are relative to the Session working directory. '
          + 'The whole patch is validated before any write; once applying starts, operations run in order, stop at the first failure, and are not rolled back.',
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
                before: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                after: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatResult(value.results) }],
      presentationMeta: (_args, value) => ({
        diffs: value.results.map(result => ({ path: result.path, oldText: result.before, newText: result.after })),
      }),
    },
    host: 'bound',
    async execute(args, exec) {
      if (exec.host !== undefined) {
        throw new Error('apply_patch (line-based) does not support exec-host calls yet; run it on the local host')
      }
      const input = typeof args.input === 'string' ? args.input : ''
      if (input.trim().length === 0) fail('input must be a non-empty patch text')
      const sections = parsePatch(input)
      const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const options = { ...(cwd === undefined ? {} : { cwd }), signal: exec.signal }
      const fs = ctx.fs

      // Validate every section and build all new contents before the first write.
      const prepared = []
      for (const section of sections) {
        let target
        try {
          target = await fs.resolve(section.path, options)
          const info = await fs.stat(target, exec.signal)
          if (section.kind === 'create') {
            if (info !== undefined && info !== null) fail(`target already exists (refusing to overwrite): ${section.path}`)
            prepared.push({ kind: 'create', target, path: section.path, content: joinLines(section.lines, '\n', section.lines.length > 0), before: null })
          } else if (section.kind === 'delete') {
            if (info === undefined || info === null) fail(`target not found: ${section.path}`)
            prepared.push({ kind: 'delete', target, path: section.path })
          } else {
            if (info === undefined || info === null) fail(`target not found: ${section.path}`)
            const raw = await fs.readText(target, exec.signal)
            const eol = detectEol(raw)
            const { lines, trailing } = splitLines(raw)
            const updated = applyHunks(lines, section.hunks, section.path)
            prepared.push({ kind: 'update', target, path: section.path, content: joinLines(updated, eol, trailing), before: raw })
          }
        } catch (error) {
          throw fsFailure(error, target)
        }
      }

      // Commit in patch order; the first failure stops the rest without rollback.
      const results = []
      for (const item of prepared) {
        const { target } = item
        try {
          if (item.kind === 'delete') {
            const outcome = await fs.deleteFile(target, undefined, exec.signal, undefined)
            ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
            results.push({ path: fs.processPath(target), operation: 'delete', before: outcome.before ?? null, after: null })
          } else {
            const outcome = await fs.writeText(target, item.content, undefined, exec.signal, undefined)
            ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
            results.push({ path: fs.processPath(target), operation: item.kind, before: item.before, after: item.content })
          }
        } catch (error) {
          throw fsFailure(error, target)
        }
      }
      return { results }
    },
    // Result-time diff card from the applied metadata; errors and malformed
    // replay metadata fall back to the generic result rendering.
    presentResult(_args, result) {
      if (result.isError) return undefined
      const meta = result.meta
      if (meta === null || typeof meta !== 'object' || !Array.isArray(meta.diffs)) return undefined
      return { card: 'diff', title: 'Apply patch', diffs: meta.diffs }
    },
  }))
}