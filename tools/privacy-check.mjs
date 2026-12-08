// Blocks private details from ever entering the repository: run by the git hooks in .githooks on every commit
// (staged lines and the commit message) and by hand with --all for the whole tree. Exits 1 with the offending lines.
// Usage: node tools/privacy-check.mjs --staged | --msg <file> | --all
//
// The rules below are generic. Words private to you (your name, your server's address, the titles of your own films)
// go in `.privacy-local` at the repository root, which git ignores: one rule per line, a regular expression, a tab,
// then what it means. Lines starting with # are comments.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const RULES = [
  [/\b[A-Za-z]:[\\/](Users|home)\b/i, 'a local Windows path'],
  [/\/(c|d)\/Users\/|\/home\/[a-z]+\/|\/Users\/[A-Za-z]+\//, 'a local path'],
  [/[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|anthropic\.com)[A-Za-z0-9.-]+\.[a-z]{2,}/, 'an email address'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b(?<!127\.0\.0\.1)/, 'an IP address'],
  [/\b(api[_-]?key|password|token)\s*[:=]\s*['"][^'"]{6,}/i, 'a credential'],
]
const LOCAL = '.privacy-local'
if (existsSync(LOCAL)) {
  for (const line of readFileSync(LOCAL, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue
    const [re, what = 'a private word'] = line.split('\t')
    RULES.push([new RegExp(re, 'i'), what])
  }
}
// The commit attribution trailer is allowed: "Co-Authored-By: Claude <model> <version> <noreply@anthropic.com>"
const ALLOWED_LINE = /^Co-Authored-By: Claude [A-Za-z]+ [\d.]+ <noreply@anthropic\.com>$/

function scan(lines, where) {
  const hits = []
  for (const { text, at } of lines) {
    if (ALLOWED_LINE.test(text.trim())) continue
    for (const [re, what] of RULES) if (re.test(text)) hits.push(`${where}${at}: ${what}: ${text.trim().slice(0, 120)}`)
  }
  return hits
}

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const mode = process.argv[2]
let hits = []
if (mode === '--staged') {
  let file = ''
  const lines = []
  for (const l of git('diff', '--cached', '--unified=0', '--no-color', '--', '.', ':!package-lock.json', ':!tools/privacy-check.mjs').split('\n')) {
    if (l.startsWith('+++ b/')) file = l.slice(6)
    else if (l.startsWith('+') && !l.startsWith('+++')) lines.push({ text: l.slice(1), at: file })
  }
  hits = scan(lines, '')
} else if (mode === '--msg') {
  const text = readFileSync(process.argv[3], 'utf8')
  hits = scan(text.split('\n').filter((l) => !l.startsWith('#')).map((t, i) => ({ text: t, at: `line ${i + 1}` })), 'commit message ')
} else if (mode === '--all') {
  for (const f of git('ls-files').split('\n').filter((f) => f && f !== 'package-lock.json' && f !== 'tools/privacy-check.mjs')) {
    const text = readFileSync(f, 'utf8')
    hits.push(...scan(text.split('\n').map((t, i) => ({ text: t, at: `:${i + 1}` })), f))
  }
  for (const c of git('log', '--format=%H%x00%B%x01').split('\x01').filter((c) => c.trim())) {
    const [hash, body] = c.trim().split('\x00')
    hits.push(...scan(body.split('\n').map((t, i) => ({ text: t, at: ` line ${i + 1}` })), `commit ${hash.slice(0, 7)}`))
  }
  // every line ever added, in every commit (history keeps what the tree no longer has)
  let commit = ""
  let file = ""
  const lines = []
  for (const l of git('log', '-p', '--unified=0', '--no-color', '--format=@@commit %h', '--', '.', ':!package-lock.json', ':!tools/privacy-check.mjs').split('\n')) {
    if (l.startsWith("@@commit ")) commit = l.slice(9)
    else if (l.startsWith("+++ b/")) file = l.slice(6)
    else if (l.startsWith("+") && !l.startsWith("+++")) lines.push({ text: l.slice(1), at: ` (history ${commit} ${file})` })
  }
  hits.push(...scan(lines, "").filter((h) => !hits.some((x) => x.endsWith(h.split(": ").slice(2).join(": ")))))
} else {
  console.error('usage: node tools/privacy-check.mjs --staged | --msg <file> | --all')
  process.exit(2)
}
if (hits.length) {
  console.error(`privacy-check: blocked, ${hits.length} finding(s):\n${hits.join('\n')}`)
  process.exit(1)
}
console.log('privacy-check: clean')
