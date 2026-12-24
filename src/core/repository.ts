import { createHash, randomUUID } from 'node:crypto'
import { access, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { CommitIdentity, LogOptions, RepoApi } from '../shared/api'
import type {
  Analytics,
  AnalyticsCommit,
  AnalyticsOptions,
  BlameResult,
  BranchCommit,
  BranchInfo,
  BulkResolutionResult,
  ChangedFile,
  CherryPickOptions,
  CommitDetails,
  CommitInfo,
  Comparison,
  ConflictDetails,
  ConflictResolution,
  DiffSource,
  FileApplyMode,
  FileContent,
  FileDiff,
  FileHistoryEntry,
  FileStatus,
  LineAction,
  LineKey,
  LineStats,
  OperationResult,
  OperationState,
  PartialApplyOptions,
  PushOptions,
  RebasePlan,
  RebaseStep,
  RemoteInfo,
  RepoRefs,
  RepoInfo,
  RepoStatus,
  StashInfo,
  TagInfo
} from '../shared/types'
import { buildPartialPatch, parseDiff, quotePath, trimTruncated } from './diff'
import { DIFF_MAX_BYTES } from '../shared/types'
import { t } from '../shared/i18n'
import { invalidIdentityField } from '../shared/commitIdentity'
import { chunkArgs } from './chunk'
import { GitError, runGit, type RunOptions, type RunResult } from './exec'
import { openRegularFile, readRegularFile, resolveInside, resolveInsideParent, resolveInsideReal } from './paths'
import { hasSeveralSlashes, readRemoteNames, splitRemoteRef } from './remoteNames'

/** Saída de diff sem cor e sem programa externo de diff, qualquer que seja a configuração. */
const PLAIN_DIFF = ['--no-color', '--no-ext-diff']
const DIFF_ARGS = [
  'diff',
  ...PLAIN_DIFF,
  '--no-textconv',
  '--full-index',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '-U3'
]
/** Contexto do diff "arquivo inteiro": maior que qualquer arquivo de texto razoável. */
const FULL_CONTEXT = '-U1000000'
const diffArgs = (fullFile = false) => (fullFile ? DIFF_ARGS.map((a) => (a === '-U3' ? FULL_CONTEXT : a)) : DIFF_ARGS)
/** Maior arquivo que o editor embutido abre (acima disso, o editor externo é o caminho). */
const EDITABLE_MAX_BYTES = 2 * 1024 * 1024
const FS = '\x1f'
/** Separador (0x1d) entre a mensagem do commit e a lista de arquivos do `--numstat`. */
const GS = '\x1d'
/** Máximo de commits que os dashboards leem por vez (os mais recentes) e de arquivos da árvore atual. */
const ANALYTICS_LIMIT = 20_000
const ANALYTICS_TREE_LIMIT = 100_000
/**
 * Versão do formato do resultado de `analytics` que entra na chave de cache. Mude-a quando o formato
 * (campos, ordem, regras de contagem) mudar, para que caches gravados em disco por versões antigas não
 * sejam servidos como se ainda valessem.
 */
export const ANALYTICS_CACHE_VERSION = 1
/** Prefixos de refs que `analytics` lê (`--branches --remotes --tags`); as demais não mudam o resultado. */
const ANALYTICS_REF_PREFIXES = ['refs/heads/', 'refs/remotes/', 'refs/tags/']
/** Quantos registros do log são convertidos antes de ceder a vez ao event loop (a conversão é síncrona). */
const ANALYTICS_YIELD_EVERY = 1000

const analyticsScope = (options: AnalyticsOptions): 'all' | 'head' => (options.scope === 'head' ? 'head' : 'all')
/** Mesmo limite para `analytics` e `analyticsKey`: sem isso, a chave e o resultado poderiam falar de tamanhos diferentes. */
const analyticsLimit = (options: AnalyticsOptions): number => Math.max(1, Math.min(Math.floor(options.limit ?? ANALYTICS_LIMIT), 200_000))
/** SHA-1 do texto unido: a lista de refs pode ter ~70 KB, e a chave precisa ser curta para o nome do arquivo de cache. */
const analyticsHash = (parts: string[]): string => createHash('sha1').update(['v' + ANALYTICS_CACHE_VERSION, ...parts].join('\n')).digest('hex')
/** Cede a vez ao event loop: o processo principal atende janelas e IPC entre um lote de registros e outro. */
const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve))
const RS = '\x1e'
/**
 * Vai em todo `log`/`show` cujo formato tem `%D`: com `log.decorate=full` na configuração do usuário, o `%D` sairia
 * como `refs/heads/main`. Com a opção ele sai curto, e sem ligar os filtros de decoração (`log.excludeDecoration`),
 * como faria `--decorate=short`.
 */
const NO_DECORATE = '--no-decorate'
const ANALYTICS_FORMAT = '%x1e%H%x1f%P%x1f%aN%x1f%aE%x1f%cN%x1f%cE%x1f%at%x1f%ct%x1f%s%x1f%D%x1f%b%x1d'
const COMMIT_FORMAT = ['%H', '%P', '%an', '%ae', '%at', '%s', '%D'].join('%x1f') + '%x1e'

/** Separa o texto da mensagem dos trailers ("Signed-off-by:", "Co-authored-by:"…) no fim dela. */
function splitTrailers(body: string): { text: string; signedOff: boolean; coAuthors: number } {
  let signedOff = false
  let coAuthors = 0
  const lines = body.replace(/\s+$/, '').split('\n')
  while (lines.length) {
    const line = lines[lines.length - 1]
    if (/^signed-off-by:/i.test(line)) signedOff = true
    else if (/^co-authored-by:/i.test(line)) coAuthors++
    else if (line.trim() !== '' && !/^[A-Za-z][A-Za-z-]*: /.test(line)) break
    lines.pop()
  }
  return { text: lines.join('\n').trim(), signedOff, coAuthors }
}

type RefKind = 'ref' | 'commit' | 'branch' | 'branchName' | 'tagName'

/** Erro com a mensagem traduzida. */
const failure = (...message: Parameters<typeof t>) => new Error(t(...message))

function assertRef(ref: string, kind: RefKind = 'ref'): void {
  if (!ref || ref.startsWith('-') || /[\s\0]/.test(ref)) throw failure(`core.invalidRef.${kind}`, { ref })
}

const assertCommit = (sha: string): void => assertRef(sha, 'commit')

/** Resultado de uma operação que terminou sem conflito. */
const succeeded = (message: string): OperationResult => ({ ok: true, message, conflicts: [] })

/** Linhas não vazias de uma saída do git. */
const nonEmptyLines = (output: string): string[] => output.split('\n').filter(Boolean)
/** Campos não vazios de uma saída com `-z`. */
const nulFields = (output: string): string[] => output.split('\0').filter(Boolean)
/** Conjunto para comparar caminhos sem diferenciar maiúsculas. */
const lowerSet = (paths: readonly string[]): Set<string> => new Set(paths.map((path) => path.toLowerCase()))
/** Byte nulo no começo do conteúdo: binário. */
const isBinary = (buffer: Buffer): boolean => buffer.subarray(0, 8000).includes(0)

/** Saída 1 é uma resposta ("não"), e não um erro. */
const ONE_IS_NO: RunOptions = { okExitCodes: [0, 1] }

/** O rebase por patches (`rebase.backend=apply`) grava através de link simbólico, fora do repositório; o padrão, não (#318). */
const SAFE_REBASE = ['-c', 'rebase.backend=merge']
const VERIFY = ['rev-parse', '--verify', '--quiet']
const VERIFY_HEAD = [...VERIFY, 'HEAD']
/** Refs de um `log` de todo o histórico; HEAD só entra quando existe. */
const allRefs = (hasHead: boolean): string[] => ['--branches', '--remotes', '--tags', ...(hasHead ? ['HEAD'] : [])]

function parseCommitFields(fields: string[]): CommitInfo {
  const [sha, parents, author, email, date, subject, refs] = fields
  return {
    sha,
    parents: parents ? parents.split(' ') : [],
    author,
    email,
    date: Number(date) * 1000,
    subject: subject ?? '',
    refs: refs ? refs.split(', ').filter(Boolean) : []
  }
}

/** Registros do `git log` cujo formato termina em RS, sem a quebra de linha que o git põe entre eles. */
function logRecords(stdout: string): string[] {
  return stdout
    .split(RS)
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
}

/** Saída do `git log` com COMMIT_FORMAT (registros separados por RS) em commits. */
function parseLogOutput(stdout: string): CommitInfo[] {
  return logRecords(stdout).map((r) => parseCommitFields(r.split(FS)))
}

/**
 * Acrescenta a entrada de letra `status` cujos caminhos vêm depois de `parts[i]` (dois em renomeação e cópia, o antigo
 * primeiro) e devolve quantos campos ela ocupa, contando o de `parts[i]`.
 */
function pushChange(files: ChangedFile[], status: string, parts: readonly string[], i: number): number {
  if (status === 'R' || status === 'C') {
    files.push({ status, oldPath: parts[i + 1], path: parts[i + 2] })
    return 3
  }
  files.push({ status, path: parts[i + 1] })
  return 2
}

function parseNameStatus(output: string): ChangedFile[] {
  const parts = nulFields(output)
  const files: ChangedFile[] = []
  for (let i = 0; i < parts.length; ) i += pushChange(files, parts[i][0], parts, i)
  return files
}

/** Contagens como o `--numstat` as escreve: "-" é arquivo binário. */
const lineStats = (added: string, removed: string): LineStats =>
  added === '-' ? { binary: true } : { additions: Number(added), deletions: Number(removed) }

/**
 * Lê a saída de `git diff --numstat -z`: linhas adicionadas/removidas por arquivo (pelo caminho novo).
 * Renomeações vêm como "a\td\t" seguido dos caminhos antigo e novo; binários como "-\t-\tcaminho".
 */
export function parseNumstat(output: string): Map<string, LineStats> {
  const stats = new Map<string, LineStats>()
  const parts = output.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(parts[i])
    if (!m) continue
    let path = m[3]
    if (path === '') {
      path = parts[i + 2] ?? ''
      i += 2
    }
    stats.set(path, lineStats(m[1], m[2]))
  }
  return stats
}

/** Junta as contagens de linhas a cada arquivo da lista (pelo caminho atual). */
function withStats<T extends { path: string }>(files: T[], stats: Map<string, LineStats>): T[] {
  return files.map((f) => ({ ...f, ...stats.get(f.path) }))
}

/**
 * Teto de arquivos novos contados. Só os primeiros desta quantidade (na ordem do git) ganham contagem; os demais
 * ficam sem contagem, como os binários. Sem teto, um repositório com milhares de arquivos novos leria todos a cada
 * atualização da tela.
 */
export const UNTRACKED_STATS_LIMIT = 1000
/** Arquivo novo maior que isto não é lido para contar linhas (fica sem contagem). */
const UNTRACKED_STATS_MAX_BYTES = 1024 * 1024
/**
 * Leituras de arquivos novos ao mesmo tempo. Sem limite, cada leitura segura um descritor de arquivo: com 2.000
 * arquivos novos, 2.000 descritores abertos de uma vez.
 */
const UNTRACKED_READS_AT_ONCE = 8

/**
 * Roda `fn` em cada item, com no máximo `limit` em andamento. Fila de poucas tarefas, sem dependência: um
 * `Promise.all` sobre a lista inteira abriria tudo de uma vez.
 */
async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/** Linhas de um arquivo novo: todas são adições. Binário (byte nulo no começo) não tem contagem. */
function countNewLines(buffer: Buffer): LineStats {
  if (isBinary(buffer)) return { binary: true }
  const text = buffer.toString('utf8')
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  return { additions: lines, deletions: 0 }
}

/**
 * Formato de `git show` que traz o commit inteiro numa chamada: os campos de COMMIT_FORMAT, depois committer e
 * corpo. Os mesmos campos que `commitDetails` lia antes com `git show -s`, agora seguidos do RS que fecha o cabeçalho.
 */
const COMMIT_DETAILS_FORMAT = ['%H', '%P', '%an', '%ae', '%at', '%s', '%D', '%cn', '%b'].join('%x1f') + '%x1e'

/**
 * Lê a saída de `git show --format=COMMIT_DETAILS_FORMAT -z --raw --numstat -M -m --first-parent <sha>`.
 *
 * Com `-z` a saída tem, nesta ordem: o cabeçalho (campos, depois RS) terminado em NUL; um '\n' de separação
 * (só se houver arquivos); as entradas `--raw` (`:modoA modoB shaA shaB STATUS` NUL caminho NUL, e em
 * renomeação/cópia `STATUS` NUL antigo NUL novo NUL); e as do `--numstat` (`adições TAB remoções TAB` NUL caminho NUL,
 * e em renomeação o caminho vem vazio e são dois caminhos depois: antigo NUL novo NUL).
 *
 * O cabeçalho não tem NUL (git não aceita NUL numa mensagem), então o primeiro NUL o separa do resto. No resto,
 * as entradas `--raw` começam sempre com ':' e as do `--numstat` nunca: o parser avança pelo número de caminhos
 * que cada entrada ocupa e só testa o início das entradas. Assim um caminho que começa com ':' ou com dígito
 * nunca é confundido com uma entrada.
 */
export function parseCommitShow(output: string): CommitDetails {
  const nul = output.indexOf('\0')
  const header = (nul < 0 ? output : output.slice(0, nul)).replace(/\x1e$/, '')
  const fields = header.split(FS)
  const info = parseCommitFields(fields)
  const rest = nul < 0 ? '' : output.slice(nul + 1).replace(/^\n/, '')
  const parts = rest.split('\0')
  if (parts[parts.length - 1] === '') parts.pop()
  const files: ChangedFile[] = []
  let i = 0
  while (i < parts.length && parts[i].startsWith(':')) {
    // Metadado: ":modoA modoB shaA shaB STATUS". O STATUS é o último campo; R/C trazem dois caminhos.
    const meta = parts[i].split(' ')
    i += pushChange(files, meta[meta.length - 1][0], parts, i)
  }
  const stats = parseNumstat(parts.slice(i).join('\0'))
  return {
    ...info,
    committer: fields[7],
    body: (fields[8] ?? '').trim(),
    files: withStats(files, stats)
  }
}

/** Soma contagens (ex.: o mesmo arquivo em vários commits). */
function addStats(a: LineStats, b: LineStats): LineStats {
  if (a.binary || b.binary) return { binary: true }
  return { additions: (a.additions ?? 0) + (b.additions ?? 0), deletions: (a.deletions ?? 0) + (b.deletions ?? 0) }
}

/** `xy` são as duas letras do porcelain: a situação no índice e na pasta de trabalho. */
function fileStatus(path: string, [index, worktree]: string, kind?: 'untracked' | 'conflicted'): FileStatus {
  return { path, index, worktree, untracked: kind === 'untracked', conflicted: kind === 'conflicted' }
}

export function parseStatus(output: string): RepoStatus {
  const status: RepoStatus = {
    branch: null,
    detached: false,
    headSha: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    conflicted: []
  }
  const parts = output.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (!p) continue
    if (p.startsWith('# ')) {
      const [key, ...rest] = p.slice(2).split(' ')
      const value = rest.join(' ')
      if (key === 'branch.oid') status.headSha = value === '(initial)' ? null : value
      else if (key === 'branch.head') {
        status.detached = value === '(detached)'
        status.branch = status.detached ? null : value
      } else if (key === 'branch.upstream') status.upstream = value
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value)
        if (m) {
          status.ahead = Number(m[1])
          status.behind = Number(m[2])
        }
      }
      continue
    }
    const fields = p.split(' ')
    let entry: FileStatus | null = null
    if (p[0] === '1') {
      entry = fileStatus(fields.slice(8).join(' '), fields[1])
    } else if (p[0] === '2') {
      entry = { ...fileStatus(fields.slice(9).join(' '), fields[1]), origPath: parts[++i] }
    } else if (p[0] === 'u') {
      entry = fileStatus(fields.slice(10).join(' '), fields[1], 'conflicted')
    } else if (p[0] === '?') {
      entry = fileStatus(p.slice(2), '??', 'untracked')
    }
    if (!entry) continue
    if (entry.conflicted) status.conflicted.push(entry)
    else if (entry.untracked) status.unstaged.push(entry)
    else {
      // Cópias: o mesmo arquivo pode ter contagens diferentes no stage e fora dele.
      if (entry.index !== '.') status.staged.push({ ...entry })
      if (entry.worktree !== '.') status.unstaged.push({ ...entry })
    }
  }
  return status
}

/** Coloca um caminho entre aspas simples para o shell que o git usa nos editores e em `exec`. */
function shellQuote(path: string): string {
  return `'${path.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`
}

function parseBlame(path: string, output: string): BlameResult {
  const result: BlameResult = { path, lines: [], commits: {} }
  const rows = output.split('\n')
  let current: string | null = null
  let finalLine = 0
  for (const row of rows) {
    if (row.startsWith('\t')) {
      if (current) result.lines.push({ sha: current, line: finalLine, content: row.slice(1) })
      continue
    }
    const header = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ (\d+)/.exec(row)
    if (header) {
      current = header[1]
      finalLine = Number(header[2])
      result.commits[current] ??= { sha: current, author: '', email: '', date: 0, summary: '' }
      continue
    }
    if (!current) continue
    const commit = result.commits[current]
    const space = row.indexOf(' ')
    const key = space === -1 ? row : row.slice(0, space)
    const value = space === -1 ? '' : row.slice(space + 1)
    if (key === 'author') commit.author = value
    else if (key === 'author-mail') commit.email = value.replace(/^<|>$/g, '')
    else if (key === 'author-time') commit.date = Number(value) * 1000
    else if (key === 'summary') commit.summary = value
  }
  return result
}

/** Um trecho do nome do remoto, entre barras: não parece opção, não é oculto e não tem espaço. */
const REMOTE_SEGMENT = /^[A-Za-z0-9][\w.-]*$/

/** Acesso de alto nível a um repositório git, usado pela interface gráfica. */
/** Valida nome e URL de um remote antes de passá-los ao git (nada que pareça opção ou tenha espaços). */
function checkRemote(name: string, url: string): { name: string; url: string } {
  const cleanName = String(name ?? '').trim()
  const cleanUrl = String(url ?? '').trim()
  // O git aceita barra no nome (`my/remote`): a regra vale para cada trecho, o que recusa barra sobrando.
  const valid = cleanName.split('/').every((part) => REMOTE_SEGMENT.test(part) && !part.endsWith('.lock'))
  if (!valid || cleanName.includes('..')) throw failure('remotes.invalidName')
  if (!cleanUrl || cleanUrl.startsWith('-') || /[\0\r\n]/.test(cleanUrl)) throw failure('remotes.invalidUrl')
  return { name: cleanName, url: cleanUrl }
}

/** Campos lidos de cada branch (`git for-each-ref`), separados por %1f. */
const BRANCH_FORMAT = [
  '%(refname)',
  '%(refname:short)',
  '%(objectname)',
  '%(upstream)',
  '%(upstream:track,nobracket)',
  '%(HEAD)',
  '%(committerdate:unix)',
  '%(contents:subject)'
].join('%1f')

/** Alguma linha de BRANCH_FORMAT é uma ref remota com duas barras ou mais depois de `refs/remotes/`. */
const SLASHED_REMOTE_REF = /^refs\/remotes\/[^/\x1f\n]*\/[^/\x1f\n]*\//m
const NO_REMOTE_NAMES: ReadonlySet<string> = new Set()

/** Ref completa de uma branch: sem ambiguidade com tag de mesmo nome. */
const branchRef = (name: string) => `refs/heads/${name}`
/** O nome curto de uma ref de branch; o que não é uma fica como está. */
const shortBranch = (ref: string) => ref.replace(/^refs\/heads\//, '')

/** A ref sem o prefixo de branch local ou remota. */
const branchName = (fullRef: string) => fullRef.replace(/^refs\/(heads|remotes)\//, '')

/**
 * Nome de cada branch, por `fullRef`: a ref sem o prefixo, que é o que o `%D` do log traz. O `%(refname:short)` vira
 * `heads/x` quando há uma tag `x`, e a etiqueta não achava a branch. Exceção: com local e remota de mesmo nome
 * (`origin/x`), as duas ficam com o curto do git, para os nomes continuarem únicos.
 */
function branchNames(rows: readonly string[][]): Map<string, string> {
  const locals = new Set<string>()
  for (const [fullRef] of rows) if (fullRef.startsWith('refs/heads/')) locals.add(branchName(fullRef))
  const shared = new Set<string>()
  for (const [fullRef] of rows) if (fullRef.startsWith('refs/remotes/') && locals.has(branchName(fullRef))) shared.add(branchName(fullRef))
  return new Map(rows.map(([fullRef, short]) => [fullRef, shared.has(branchName(fullRef)) ? short : branchName(fullRef)]))
}

/** `name` é a ref sem `refs/tags/`; o curto do git só vai em `rev` quando difere (branch ou remota de mesmo nome). */
function tagInfo(fullRef: string, short: string, sha: string): TagInfo {
  const name = fullRef.slice('refs/tags/'.length)
  return { name, ...(short === name ? {} : { rev: short }), sha }
}

function parseBranches(stdout: string, remoteNames: ReadonlySet<string>): BranchInfo[] {
  const rows = nonEmptyLines(stdout)
    .map((line) => line.split(FS))
    .filter(([fullRef]) => !fullRef.endsWith('/HEAD'))
  const names = branchNames(rows)
  const branches: BranchInfo[] = []
  for (const [fullRef, short, sha, upstream, track, head, date, subject] of rows) {
    const name = names.get(fullRef) ?? short
    const remote = fullRef.startsWith('refs/remotes/')
      ? (splitRemoteRef(fullRef.slice('refs/remotes/'.length), remoteNames)?.remote ?? fullRef.split('/')[2])
      : null
    branches.push({
      name,
      // O curto do git é a forma sem ambiguidade: só vai quando o nome sozinho não serve como revisão.
      ...(short === name ? {} : { rev: short }),
      fullRef,
      remote,
      sha,
      // Igual ao `name` da branch acompanhada; se ela não existe mais, a ref sem o prefixo.
      upstream: upstream ? (names.get(upstream) ?? branchName(upstream)) : null,
      ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
      behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
      current: head === '*',
      date: Number(date) * 1000,
      subject: subject ?? ''
    })
  }
  return branches
}

/**
 * Caracteres que o git não aceita em nome de branch. Num refspec do `fetch` eles mudariam o que é gravado
 * (`origin/x:refs/heads/main` escreveria na main), então são recusados antes de qualquer processo.
 */
const FORBIDDEN_IN_BRANCH = /[:*?[\\^~]/
/** Máximo de arquivos citados quando a troca ou a atualização é recusada; o resto vira uma contagem. */
const REFUSED_FILES_SHOWN = 10
/** Conferências de disco ao mesmo tempo antes de um merge. */
const DISK_CHECKS_AT_ONCE = 8

/**
 * O que a conferência de junção vai acompanhar: a troca (`switch`), a troca que pode ter de ser desfeita (`round-trip`,
 * a ida do `checkoutAndUpdate`), o merge comum ou a árvore de uma revisão que outra operação vai pôr no disco (`tree`).
 */
type LinkCheck = 'switch' | 'round-trip' | 'merge' | 'tree'

/** Os caminhos pedidos são nomes, nunca padrões: um arquivo chamado `*.txt` ou `:(top)x` é só um arquivo. */
const LITERAL = '--literal-pathspecs'
/** Cada item numa linha, para os comandos que leem a entrada padrão: a linha de comando não tem esse tamanho. */
const asLines = (items: readonly string[]) => items.map((item) => `${item}\n`).join('')

/** Só o git do Windows atravessa junção. Função, e não constante: os testes trocam a plataforma em execução. */
const onWindows = () => process.platform === 'win32'

/** Só os caminhos, inteiros (`-z`) e com a renomeação como remoção e criação: os dois lados contam. */
const ONLY_NAMES = ['-z', '--name-only', '--no-renames']

/**
 * `log` que só lista os caminhos tocados, com as revisões pela entrada padrão. A configuração do usuário não muda a
 * saída: sem isso o merge ou o commit raiz sairiam vazios, e o texto da assinatura grudaria num nome. Sem teto, porque
 * um caminho cortado ficaria sem conferência; a saída acompanha o que a operação vai repetir.
 */
const TOUCHED_ARGS = [
  '-c',
  'log.diffMerges=separate',
  'log',
  '--root',
  '--no-show-signature',
  '--format=',
  ...ONLY_NAMES,
  '--ignore-missing',
  '--stdin'
]

/** O caminho e as pastas acima dele: `a/b/c` dá `a`, `a/b` e `a/b/c`. */
function withParents(path: string): string[] {
  const names = path.split('/')
  return names.map((_, i) => names.slice(0, i + 1).join('/'))
}

/** As pastas acima dos caminhos, sem eles. */
const foldersAbove = (paths: readonly string[]) => paths.flatMap((path) => withParents(path).slice(0, -1))

/** O texto de um arquivo; vazio quando não dá para ler. */
const readText = (path: string) => readFile(path, 'utf8').catch(() => '')

/** Nomes das saídas com `-z` de um comando rodado em lotes. */
function splitNul(results: readonly RunResult[]): string[] {
  return results.flatMap((r) => nulFields(r.stdout))
}

/** Recusa que lista os arquivos que seriam sobrescritos, com teto. */
function overwriteRefusal(files: readonly string[]): Error {
  const shown = files.slice(0, REFUSED_FILES_SHOWN)
  if (files.length > shown.length) shown.push(t('core.otherFiles', { count: files.length - shown.length }))
  return failure('core.overwritten', { files: shown.join('\n') })
}

/**
 * Traduz as recusas conhecidas do git ao trocar de branch ou atualizar (a saída do git vem sempre em inglês).
 * Fora desses casos devolve o erro original.
 */
function explainRefusal(error: unknown): unknown {
  if (!(error instanceof GitError)) return error
  // A mensagem pode ter várias seções (alterados e não rastreados), cada uma com os arquivos em linhas recuadas.
  const files = new Set<string>()
  let listing = false
  for (const line of error.stderr.split('\n')) {
    if (/would be overwritten by (checkout|merge)|would lose untracked files/.test(line)) listing = true
    else if (listing && /^[\t ]/.test(line)) files.add(line.replace(/^[\t ]+/, ''))
    else listing = false
  }
  if (files.size > 0) return overwriteRefusal([...files])
  const worktree = /is already (?:used by worktree|checked out) at '(.*)'/.exec(error.stderr)
  if (worktree) return failure('core.branchInWorktree', { path: worktree[1] })
  if (error.stderr.includes('Not possible to fast-forward')) return failure('core.notFastForward')
  return error
}

/** Caminhos por comando git ao resolver vários conflitos: a linha de comando tem limite de tamanho. */
const CONFLICT_BATCH = 100

/** Mensagem legível de um erro qualquer (para o resultado de operações em lote). */
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Existe arquivo ou pasta neste caminho (equivale a existsSync, mas assíncrono). */
async function exists(path: string | undefined): Promise<boolean> {
  if (!path) return false
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}


/** Lê só os primeiros `bytes` bytes do arquivo (o descritor é fechado mesmo se a leitura falhar). */
async function readFileHead(full: string, bytes: number): Promise<Buffer> {
  const handle = await openRegularFile(full)
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/** Linhas `pick` do `sequencer/todo`; sem o arquivo, nenhuma. */
async function readPicks(todoPath: string): Promise<string[]> {
  const todo = await readText(todoPath)
  return todo.split('\n').filter((l) => /^\s*pick\b/.test(l))
}

export class GitRepository implements RepoApi {
  private emptyTreeSha: string | null = null
  /** Renomeados no stage (caminho novo → antigo), da última leitura de `status()`. */
  private stagedRenames = new Map<string, string>()
  /** Pasta .git, resolvida uma vez (no `open` já vem junto, com o mesmo processo que acha a raiz). */
  private gitDirPath: Promise<string> | null = null
  /** Caminhos de MERGE_HEAD, rebase-merge etc.: não mudam enquanto o repositório está aberto. */
  private operationPaths: Promise<string[]> | null = null
  /**
   * Quantos commits o último cherry-pick de vários commits recebeu. O git só guarda os que faltam
   * (`sequencer/todo`), então o total vem daqui; sem ele (app reaberto no meio) o banner não mostra "N de M".
   */
  private cherryTotal = 0
  /** O HEAD já foi visto existindo: os próximos logs dispensam o rev-parse de verificação. */
  private headBorn = false

  constructor(readonly root: string) {}

  static async open(path: string): Promise<GitRepository> {
    // Um processo só: a raiz e a pasta .git (duas linhas, nessa ordem). Cada processo custa caro no Windows.
    const { stdout } = await runGit(path, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])
    const [top, gitDir] = stdout.split('\n')
    // No Windows o git informa "C:/pasta"; guardar no formato do sistema evita comparações de texto erradas.
    const repo = new GitRepository(resolve(top.trim()))
    if (gitDir?.trim()) repo.gitDirPath = Promise.resolve(resolve(gitDir.trim()))
    return repo
  }

  /** Pasta .git deste repositório. Só vai ao git na primeira vez (ou se a instância foi criada direto). */
  gitDir(): Promise<string> {
    if (!this.gitDirPath) {
      this.gitDirPath = this.output(['rev-parse', '--absolute-git-dir']).then(
        (stdout) => resolve(this.root, stdout.trim()),
        (error) => {
          // Falha não fica guardada: a próxima chamada tenta de novo.
          this.gitDirPath = null
          throw error
        }
      )
    }
    return this.gitDirPath
  }

  static async init(path: string): Promise<GitRepository> {
    await runGit(path, ['init'])
    return GitRepository.open(path)
  }

  private git(args: string[], options?: RunOptions) {
    return runGit(this.root, args, options)
  }

  /** Só a saída do comando. */
  private async output(args: string[], options?: RunOptions): Promise<string> {
    return (await this.git(args, options)).stdout
  }

  /** Pergunta de sim ou não ao git: saída 0 é sim, 1 é não; outra é erro. */
  private async exitsZero(args: string[]): Promise<boolean> {
    return (await this.git(args, ONE_IS_NO)).exitCode === 0
  }

  /** Remotos do config, do disco (sem processo quando a pasta .git já é conhecida, como depois do `open`). */
  private remoteNames(): Promise<ReadonlySet<string>> {
    return this.gitDir().then(readRemoteNames, () => NO_REMOTE_NAMES)
  }

  /** `splitRemoteRef` com os remotos lidos só quando há mais de um lugar onde cortar. */
  private async splitRemote(short: string) {
    return splitRemoteRef(short, hasSeveralSlashes(short) ? await this.remoteNames() : NO_REMOTE_NAMES)
  }

  private async parseBranchLines(stdout: string): Promise<BranchInfo[]> {
    return parseBranches(stdout, SLASHED_REMOTE_REF.test(stdout) ? await this.remoteNames() : NO_REMOTE_NAMES)
  }

  /**
   * Roda `git <prefix> <itens...> <suffix>` em lotes: cada chamada leva só os itens que cabem na
   * linha de comando (com milhares de caminhos ou shas ela estoura o limite do sistema). Os lotes
   * saem em sequência, na ordem da lista, e cada saída é devolvida na mesma ordem.
   */
  private async gitInBatches(prefix: string[], items: readonly string[], suffix: string[] = []): Promise<RunResult[]> {
    const results: RunResult[] = []
    for (const batch of chunkArgs(items)) results.push(await this.git([...prefix, ...batch, ...suffix]))
    return results
  }

  /**
   * Só o git 2.25+ aceita `--pathspec-from-file`. A versão é consultada uma vez por instância (não
   * por processo: cada repositório aberto tem o seu próprio estado).
   */
  private pathspecFileSupport: Promise<boolean> | null = null

  private supportsPathspecFile(): Promise<boolean> {
    this.pathspecFileSupport ??= this.output(['--version']).then(
      (stdout) => {
        const [, major, minor] = /(\d+)\.(\d+)/.exec(stdout) ?? []
        return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 25)
      },
      () => false
    )
    return this.pathspecFileSupport
  }

  /**
   * Roda `git <command> -- <caminhos>` sem limite de tamanho. Com git 2.25+ e um comando que aceita
   * `--pathspec-from-file` (`fromFile`), os caminhos vão pela entrada padrão numa chamada só; caso
   * contrário, em lotes.
   */
  private async gitPaths(command: string[], paths: readonly string[], fromFile: boolean): Promise<void> {
    if (!paths.length) return
    if (fromFile && (await this.supportsPathspecFile())) {
      await this.git([...command, '--pathspec-from-file=-', '--pathspec-file-nul'], { input: paths.map((p) => `${p}\0`).join('') })
      return
    }
    await this.gitInBatches([...command, '--'], paths)
  }

  /**
   * Patch de `base..sha` só dos caminhos pedidos, gerado em lotes e concatenado: o resultado é o
   * mesmo de um comando só. `--no-renames` faz com que um par renomeado dê o mesmo patch em qualquer
   * lote (sem ele, o lote que só tivesse um dos dois lados sairia como remoção ou criação).
   */
  private async patchForPaths(base: string, sha: string, paths: string[]): Promise<string> {
    const prefix = [LITERAL, ...DIFF_ARGS, '--binary', '--no-renames', base, sha, '--']
    const results = await this.gitInBatches(prefix, paths)
    return results.map((r) => r.stdout).join('')
  }

  // ---------------------------------------------------------------- leitura

  async info(): Promise<RepoInfo> {
    return { root: this.root, name: basename(this.root) }
  }

  /** Contagens dos arquivos novos, por caminho (ver `untrackedStats`). Guarda só os arquivos da última leitura com contagem. */
  private untrackedCache = new Map<string, { size: number; mtimeMs: number; stats: LineStats }>()

  /**
   * Situação da área de trabalho. Com `includeStats`, inclui quantas linhas cada arquivo ganhou e perdeu: são mais
   * dois processos (numstat) e a leitura dos arquivos novos. Sem ele, é um único processo e nenhum arquivo é lido.
   * O caminho de atualização da tela pede sem contagens; só as telas que as mostram pedem com (ver `wants.stats`).
   */
  async status(includeStats = false): Promise<RepoStatus> {
    const stdout = await this.output(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'])
    const status = parseStatus(stdout)
    // Guarda o nome antigo dos renomeados no stage: o diff de um deles acha a renomeação sem o chamador passar
    // `oldPath` e sem processo git a mais (#161).
    this.stagedRenames = new Map(status.staged.flatMap((f) => (f.origPath ? [[f.path, f.origPath] as const] : [])))
    if (!includeStats) return status
    const [unstaged, staged] = await Promise.all([
      this.output(['diff', '--numstat', '-z', ...PLAIN_DIFF, '--']).then(parseNumstat),
      this.output(['diff', '--cached', '--numstat', '-z', '-M', ...PLAIN_DIFF, '--']).then(parseNumstat)
    ])
    status.staged = withStats(status.staged, staged)
    const counted = await this.untrackedStatsFor(status.unstaged.filter((f) => f.untracked).map((f) => f.path))
    status.unstaged = status.unstaged.map((f) => (f.untracked ? { ...f, ...counted.get(f.path) } : { ...f, ...unstaged.get(f.path) }))
    return status
  }

  /**
   * Contagens dos arquivos novos, em fila de poucas leituras por vez. Os que passam do teto ficam sem contagem; e o
   * cache sai dos arquivos que deixaram de ser novos ou ficaram de fora desta leitura.
   */
  private async untrackedStatsFor(paths: string[]): Promise<Map<string, LineStats>> {
    const counted = paths.slice(0, UNTRACKED_STATS_LIMIT)
    const result = new Map<string, LineStats>()
    await mapLimit(counted, UNTRACKED_READS_AT_ONCE, async (path) => {
      result.set(path, await this.untrackedStats(path))
    })
    const keep = new Set(counted)
    for (const path of this.untrackedCache.keys()) if (!keep.has(path)) this.untrackedCache.delete(path)
    return result
  }

  /**
   * Arquivo novo: um `lstat` (barato) e, só se o tamanho ou a data mudou desde a última contagem, a leitura do
   * conteúdo. Arquivo acima de 1 MB, que não é arquivo comum ou que sumiu fica sem contagem.
   * Limite conhecido: uma edição que mantém o tamanho e a data exatos não é vista até a data mudar de novo.
   */
  private async untrackedStats(path: string): Promise<LineStats> {
    // Sem `resolveInsideReal` de propósito: roda para cada arquivo novo de listas grandes. O `lstat` abaixo já ignora
    // o link do próprio arquivo, e o git não lista o conteúdo de pasta-link como arquivo novo.
    try {
      const full = resolveInside(this.root, path)
      const stat = await lstat(full)
      if (!stat.isFile() || stat.size > UNTRACKED_STATS_MAX_BYTES) return {}
      const cached = this.untrackedCache.get(path)
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.stats
      const stats = countNewLines(await readRegularFile(full))
      this.untrackedCache.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, stats })
      return stats
    } catch {
      return {}
    }
  }

  async branches(): Promise<BranchInfo[]> {
    const stdout = await this.output(['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads', 'refs/remotes'])
    return this.parseBranchLines(stdout)
  }

  async tags(): Promise<TagInfo[]> {
    const stdout = await this.output([
      'for-each-ref',
      '--sort=-creatordate',
      '--format=%(refname)%1f%(refname:short)%1f%(objectname)%1f%(*objectname)',
      'refs/tags'
    ])
    return nonEmptyLines(stdout).map((line) => {
      const [fullRef, short, sha, peeled] = line.split(FS)
      return tagInfo(fullRef, short, peeled || sha)
    })
  }

  /** Branches e tags num único comando git (a interface precisa das duas a cada atualização). */
  async refs(): Promise<RepoRefs> {
    const format = `${BRANCH_FORMAT}%1f%(*objectname)%1f%(creatordate:unix)`
    const stdout = await this.output(['for-each-ref', `--format=${format}`, 'refs/heads', 'refs/remotes', 'refs/tags'])
    const branchLines: string[] = []
    const tags: { tag: TagInfo; date: number }[] = []
    for (const line of stdout.split('\n')) {
      if (!line) continue
      const fields = line.split(FS)
      if (fields[0].startsWith('refs/tags/')) {
        // ref, nome curto, objeto (ou o objeto apontado, se a tag é anotada) e data de criação
        tags.push({ tag: tagInfo(fields[0], fields[1], fields[8] || fields[2]), date: Number(fields[9]) || 0 })
      } else branchLines.push(fields.slice(0, 8).join(FS))
    }
    // Mesma ordem de `tags()`: mais recentes primeiro e, em empate, pelo nome.
    tags.sort((a, b) => b.date - a.date || (a.tag.name < b.tag.name ? -1 : a.tag.name > b.tag.name ? 1 : 0))
    return { branches: await this.parseBranchLines(branchLines.join('\n')), tags: tags.map(({ tag }) => tag) }
  }

  async stashes(): Promise<StashInfo[]> {
    const stdout = await this.output(['stash', 'list', '--format=%gd%x1f%H%x1f%at%x1f%gs'])
    return nonEmptyLines(stdout).map((line, index) => {
      const [ref, sha, date, message] = line.split(FS)
      return { ref, index, sha, date: Number(date) * 1000, message }
    })
  }

  async log(options: LogOptions = {}): Promise<CommitInfo[]> {
    const refs = [...new Set(options.refs ?? [])]
    const ref = options.ref ?? 'HEAD'
    // Com o HEAD já visto, pula o rev-parse só nas consultas que dependem dele. Nas outras (uma branch
    // explícita sem `all`), a verificação muda o resultado, então ela sempre roda.
    // Se o HEAD virou órfão, o `git log` falha e cai no caminho completo, que devolve [] como antes.
    if (this.headBorn && (options.all || refs.length > 0 || ref === 'HEAD')) {
      const args = this.logArgs(options, refs, true)
      let stdout: string | null = null
      try {
        stdout = await this.output(args)
      } catch {
        this.headBorn = false
      }
      if (stdout !== null) return parseLogOutput(stdout)
    }
    // Só precisamos saber se já existe commit: um rev-parse custa bem menos que um status completo.
    const hasHead = await this.exitsZero(VERIFY_HEAD)
    if (hasHead) this.headBorn = true
    if (!hasHead && !options.all && refs.length === 0) return []
    const stdout = await this.output(this.logArgs(options, refs, hasHead))
    return parseLogOutput(stdout)
  }

  /** Argumentos do `git log` de `log()`: HEAD só entra quando existe (`hasHead`). */
  private logArgs(options: LogOptions, refs: string[], hasHead: boolean): string[] {
    const args = ['log', NO_DECORATE, `--format=${COMMIT_FORMAT}`, '--topo-order', `-n${options.limit ?? 500}`]
    // Página seguinte do histórico. Valida antes de ir ao git: um número inválido não pode virar um argumento.
    const skip = Math.floor(options.skip ?? 0)
    if (!(skip >= 0)) throw new Error(`Deslocamento do histórico inválido: ${options.skip}`)
    if (skip > 0) args.push(`--skip=${skip}`)
    if (options.all) {
      args.push(...allRefs(hasHead))
    } else if (refs.length > 0) {
      for (const ref of refs) assertRef(ref)
      args.push(...refs)
    } else {
      const ref = options.ref ?? 'HEAD'
      assertRef(ref)
      args.push(ref)
    }
    args.push('--')
    return args
  }

  /**
   * Cabeçalho e arquivos do commit em um processo só. `-m --first-parent` faz o merge mostrar a diferença contra o
   * primeiro pai (o mesmo que `parents[0]`); o commit raiz sai contra a árvore vazia, como o `git show` faz por padrão.
   */
  async commitDetails(sha: string): Promise<CommitDetails> {
    assertCommit(sha)
    const stdout = await this.output([
      'show',
      NO_DECORATE,
      `--format=${COMMIT_DETAILS_FORMAT}`,
      '-z',
      '--raw',
      '--numstat',
      '-M',
      ...PLAIN_DIFF,
      '-m',
      '--first-parent',
      sha,
      '--'
    ])
    return parseCommitShow(stdout)
  }

  /** Arquivos diferentes entre duas versões, com as linhas adicionadas/removidas de cada um. */
  private async filesBetween(from: string, to: string): Promise<ChangedFile[]> {
    const [names, numstat] = await Promise.all([
      this.output(['diff', '--name-status', '-z', '-M', '--no-color', from, to, '--']),
      this.output(['diff', '--numstat', '-z', '-M', ...PLAIN_DIFF, from, to, '--'])
    ])
    return withStats(parseNameStatus(names), parseNumstat(numstat))
  }

  async filesChangedBy(shas: string[]): Promise<ChangedFile[]> {
    const seen = new Map<string, ChangedFile>()
    for (const sha of shas) {
      const details = await this.commitDetails(sha)
      for (const file of details.files) {
        const previous = seen.get(file.path)
        // O mesmo arquivo em vários commits: soma as linhas de todos.
        seen.set(file.path, previous ? { ...previous, ...addStats(previous, file) } : file)
      }
    }
    return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path))
  }

  private async emptyTree(): Promise<string> {
    if (!this.emptyTreeSha) {
      const stdout = await this.output(['hash-object', '-t', 'tree', '--stdin'], { input: '' })
      this.emptyTreeSha = stdout.trim()
    }
    return this.emptyTreeSha
  }

  async diff(source: DiffSource): Promise<FileDiff[]> {
    // Com o caminho antigo no pathspec, o git acha a renomeação; só com o novo, o arquivo sai como adição inteira.
    // Sem -M (unstaged) o git não procura renomeação, então o caminho antigo fica de fora.
    const oldPath = source.oldPath ?? (source.kind === 'staged' && source.path ? this.stagedRenames.get(source.path) : undefined)
    const pathArgs = source.path
      ? ['--', source.path, ...(source.kind !== 'unstaged' && oldPath && oldPath !== source.path ? [oldPath] : [])]
      : ['--']
    const args = diffArgs(source.fullFile)
    // Teto de saída do git: sem ele, um commit de milhares de arquivos passa inteiro pelo IPC.
    // "Mostrar mesmo assim" (uncapped) tira o teto; a chave de cache muda junto, pois o pedido é outro.
    // stopAtLimit: ao passar do teto o git é parado, em vez de gerar o diff inteiro só para descartar o excedente.
    const limit = source.uncapped ? {} : { maxOutputBytes: DIFF_MAX_BYTES, stopAtLimit: true }
    const capped = async (command: string[]): Promise<FileDiff[]> => {
      const result = await this.git(command, limit)
      const files = parseDiff(result.stdout)
      return result.truncated ? trimTruncated(files) : files
    }
    switch (source.kind) {
      case 'unstaged': {
        if (source.path && (await this.isUntracked(source.path))) return [await this.untrackedDiff(source.path, source.uncapped)]
        return capped([...args, ...pathArgs])
      }
      case 'staged':
        return capped([...args, '--cached', '-M', ...pathArgs])
      case 'commit': {
        assertCommit(source.sha)
        // `sha^` é o primeiro pai (o mesmo que parents[0]), sem o `rev-list` que antes achava o pai: um processo a menos.
        try {
          return await capped([...args, '-M', `${source.sha}^`, source.sha, ...pathArgs])
        } catch (error) {
          // Commit raiz não tem `^`: o git recusa a revisão e a base passa a ser a árvore vazia. Outros erros
          // (sha inexistente, por exemplo) seguem como estavam: a segunda tentativa falharia do mesmo jeito.
          if (!(error instanceof GitError) || !/bad revision|unknown revision|ambiguous argument/.test(error.stderr)) throw error
          return capped([...args, '-M', await this.emptyTree(), source.sha, ...pathArgs])
        }
      }
      case 'range':
        assertRef(source.from)
        assertRef(source.to)
        return capped([...args, '-M', source.from, source.to, ...pathArgs])
    }
  }

  private async isUntracked(path: string): Promise<boolean> {
    const stdout = await this.output(['ls-files', '--others', '--exclude-standard', '-z', '--', path])
    return stdout.split('\0').includes(path)
  }

  /**
   * Diff sintético para um arquivo não rastreado (tudo é adição). Com teto, um arquivo maior que DIFF_MAX_BYTES
   * é lido só até o teto: não se carrega centenas de MB do disco para mostrar um trecho.
   */
  private async untrackedDiff(path: string, uncapped = false): Promise<FileDiff> {
    // `resolveInsideParent` e não `resolveInsideReal`: o `lstat` abaixo não segue o link do próprio arquivo, então
    // um link não rastreado para fora ou quebrado precisa chegar ao diff de link (120000), não à recusa.
    const full = await resolveInsideParent(this.root, path)
    const stat = await lstat(full)
    const mode = stat.isSymbolicLink() ? '120000' : stat.mode & 0o111 ? '100755' : '100644'
    const header = [
      `diff --git ${quotePath(`a/${path}`)} ${quotePath(`b/${path}`)}`,
      `new file mode ${mode}`,
      '--- /dev/null',
      `+++ ${quotePath(`b/${path}`)}`
    ]
    const file: FileDiff = {
      oldPath: null,
      newPath: path,
      path,
      changeType: 'added',
      binary: false,
      headerLines: header,
      hunks: [],
      additions: 0,
      deletions: 0
    }
    if (stat.isSymbolicLink()) {
      file.binary = true
      return file
    }
    const capped = !uncapped && stat.size > DIFF_MAX_BYTES
    let buffer = capped ? await readFileHead(full, DIFF_MAX_BYTES) : await readRegularFile(full)
    if (isBinary(buffer)) {
      file.binary = true
      return file
    }
    if (capped) {
      // Corta no último \n: a quebra de byte 0x0a nunca aparece dentro de um caractere UTF-8, e uma linha
      // pela metade não vira linha do diff. Sem \n nenhum, o trecho fica vazio.
      const cut = buffer.lastIndexOf(0x0a)
      buffer = buffer.subarray(0, cut + 1)
      file.truncated = true
    }
    const text = buffer.toString('utf8')
    if (text.length === 0) return file
    const lines = text.split('\n')
    const endsWithNewline = lines[lines.length - 1] === ''
    if (endsWithNewline) lines.pop()
    file.hunks.push({
      oldStart: 0,
      oldCount: 0,
      newStart: 1,
      newCount: lines.length,
      section: '',
      lines: lines.map((content, i) => ({ kind: 'add', content, oldLine: null, newLine: i + 1 }))
    })
    if (!endsWithNewline) file.hunks[0].lines[lines.length - 1].noNewline = true
    file.additions = lines.length
    return file
  }

  /**
   * Caminhos (MERGE_HEAD, rebase-merge…) que `operationState` confere. O git é consultado uma vez por
   * repositório aberto: esses caminhos não mudam. Se a consulta falha, a próxima chamada tenta de novo.
   */
  private resolveOperationPaths(): Promise<string[]> {
    if (!this.operationPaths) {
      const names = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer/todo']
      this.operationPaths = this.output(['rev-parse', ...names.flatMap((n) => ['--git-path', n])]).then(
        (stdout) => nonEmptyLines(stdout).map((p) => resolve(this.root, p)),
        (error) => {
          this.operationPaths = null
          throw error
        }
      )
    }
    return this.operationPaths
  }

  async operationState(): Promise<OperationState> {
    const paths = await this.resolveOperationPaths()
    const [merge, cherry, revert, rebaseMerge, rebaseApply, sequencer] = paths
    const readHead = async (p: string) => (await readFile(p, 'utf8')).trim()
    const readNumber = async (p: string) => Number((await readFile(p, 'utf8').catch(() => '0')).trim())
    // Só o sistema de arquivos, em paralelo: são seis verificações de existência, sem processo git.
    const [hasMerge, hasCherry, hasRevert, hasRebaseMerge, hasRebaseApply, hasSequencer] = await Promise.all(
      paths.map(exists)
    )
    const rebaseAt = async (dir: string, step: string, total: string): Promise<OperationState> => ({
      kind: 'rebase',
      step: await readNumber(join(dir, step)),
      total: await readNumber(join(dir, total))
    })

    if (hasRebaseMerge) return rebaseAt(rebaseMerge, 'msgnum', 'end')
    if (hasRebaseApply) return rebaseAt(rebaseApply, 'next', 'last')
    if (hasCherry) {
      const progress = hasSequencer ? await this.cherryProgress(sequencer) : {}
      return { kind: 'cherry-pick', head: await readHead(cherry), ...progress }
    }
    if (hasRevert) return { kind: 'revert', head: await readHead(revert) }
    if (hasMerge) return { kind: 'merge', head: await readHead(merge) }
    if (hasSequencer) {
      const todo = await readFile(sequencer, 'utf8')
      if (/^\s*revert\b/.test(todo)) return { kind: 'revert' }
      return { kind: 'cherry-pick', ...(await this.cherryProgress(sequencer)) }
    }
    this.cherryTotal = 0
    return { kind: 'none' }
  }

  /** `sequencer/todo` é desta sequência (e não de uma anterior ainda aberta): mesmos commits, na mesma ordem. */
  private async isSequenceOf(ordered: string[]): Promise<boolean> {
    const sequencer = (await this.resolveOperationPaths())[5]
    const picks = (await readPicks(sequencer)).map((l) => l.trim().split(/\s+/)[1] ?? '')
    return picks.length === ordered.length && picks.every((short, i) => short !== '' && ordered[i].startsWith(short))
  }

  /**
   * Passo "N de M" do cherry-pick em sequência, sem processo git: `sequencer/todo` lista o commit parado e os que
   * faltam. Só vale se o total conhecido cobre o que falta (senão a lista é de outra operação).
   */
  private async cherryProgress(todoPath: string): Promise<{ step?: number; total?: number }> {
    const remaining = (await readPicks(todoPath)).length
    const total = this.cherryTotal
    if (remaining === 0 || total < remaining || total < 2) return {}
    return { step: total - remaining + 1, total }
  }

  // ------------------------------------------------------- área de trabalho

  async stageFiles(paths: string[]): Promise<void> {
    await this.gitPaths(['add', '-A'], paths, true)
  }

  async unstageFiles(paths: string[]): Promise<void> {
    if (!paths.length) return
    const status = await this.status()
    if (status.headSha) await this.gitPaths(['restore', '--staged'], paths, true)
    else await this.gitPaths(['rm', '--cached', '-r', '-q'], paths, false)
  }

  async discardFiles(paths: string[]): Promise<void> {
    if (!paths.length) return
    const status = await this.status()
    const untracked = new Set(status.unstaged.filter((f) => f.untracked).map((f) => f.path))
    const tracked = paths.filter((p) => !untracked.has(p))
    const fresh = paths.filter((p) => untracked.has(p))
    // O git do Windows lista e apaga através de uma junção. Só as pastas: o próprio arquivo pode ser um link a descartar.
    if (onWindows()) await this.assertNotThroughLink(foldersAbove(fresh))
    await this.gitPaths(['restore', '--worktree'], tracked, true)
    await this.gitPaths(['clean', '-f', '-q'], fresh, false)
  }

  private async findFile(source: DiffSource, path: string): Promise<FileDiff> {
    // Sem teto de propósito: a ação de linhas é uma alteração pedida pelo usuário e precisa do diff inteiro.
    // As chaves `hunk:linha` dos blocos que ficaram são as mesmas com e sem teto, mas as linhas dos blocos
    // depois do corte só existem na leitura sem teto (são as que aparecem após "mostrar mesmo assim").
    const files = await this.diff({ ...source, path, uncapped: true })
    const file = files.find((f) => f.path === path || f.oldPath === path)
    if (!file) throw failure('core.noChangesIn', { path })
    return file
  }

  async applyLines(source: DiffSource, path: string, lines: LineKey[], action: LineAction): Promise<OperationResult> {
    const file = await this.findFile(source, path)
    const reverse = action === 'unstage' || action === 'discard'
    const patch = buildPartialPatch(file, lines, reverse)
    if (!patch) throw failure('core.noLinesSelected')
    if (action === 'apply') await this.assertNotThroughLink([file.path])
    const args = ['apply', '--whitespace=nowarn']
    if (action === 'stage' || action === 'unstage') args.push('--cached')
    if (reverse) args.push('-R')
    if (action === 'apply') args.push('--3way')
    args.push('-')
    try {
      await this.git(args, { input: patch })
    } catch (error) {
      if (action === 'apply') return this.conflictResult(error)
      throw error
    }
    return succeeded(t(`core.lines.${action}`, { count: lines.length }))
  }

  /**
   * `options` troca o autor e/ou a data do autor do commit refeito, e só faz sentido com `amend`. A validação vem antes
   * de qualquer processo git, e cada valor vai como UM argumento (`--author=...`, `--date=...`), sem shell.
   * `--date` muda só a data do AUTOR: a data do committer vira "agora", como em todo amend. `--author` sozinho mantém
   * a data do autor original e `--date` sozinho mantém o autor (conferido no git 2.43), então nada é lido do HEAD.
   * Sem `options` os argumentos são exatamente os de antes.
   */
  async commit(message: string, amend = false, options?: CommitIdentity | null): Promise<void> {
    if (!message.trim()) throw failure('core.commitMessageRequired')
    // `null` chega pelo canal da extensão (JSON troca `undefined` por `null`).
    const { author, date } = options ?? {}
    if (author !== undefined || date !== undefined) {
      if (!amend) throw failure('core.commitOptionsNeedAmend')
      const invalid = invalidIdentityField({ author, date })
      if (invalid === 'author') throw failure('core.authorInvalid')
      if (invalid === 'date') throw failure('core.authorDateInvalid')
    }
    await this.git(
      [
        'commit',
        '-F',
        '-',
        ...(amend ? ['--amend'] : []),
        ...(author !== undefined ? [`--author=${author}`] : []),
        ...(date !== undefined ? [`--date=${date}`] : [])
      ],
      { input: message }
    )
  }

  /** Troca só a mensagem do HEAD: o `--only` sem caminhos deixa de fora o que estiver em stage. */
  async rewordHead(message: string): Promise<void> {
    if (!message.trim()) throw failure('core.commitMessageRequired')
    await this.git(['commit', '--amend', '--only', '--allow-empty', '-F', '-'], { input: message })
  }

  // --------------------------------------------------------------- branches

  private refExists(ref: string): Promise<boolean> {
    return this.exitsZero(['show-ref', '--verify', '--quiet', ref])
  }

  private isCommit(rev: string): Promise<boolean> {
    return this.exitsZero([...VERIFY, `${rev}^{commit}`])
  }

  /**
   * `git checkout` com as recusas conhecidas traduzidas. `target` é o que a troca vai pôr no disco, para a conferência
   * de junção: a ref completa quando é branch, porque o `checkout` prefere a branch e o `diff` prefere a tag homônima.
   */
  private async switchTo(args: string[], target?: string, check?: LinkCheck): Promise<void> {
    if (target) await this.assertNoLooseLinks(target, check)
    try {
      await this.git(['checkout', ...args])
    } catch (error) {
      throw explainRefusal(error)
    }
  }

  async checkout(ref: string): Promise<void> {
    assertRef(ref)
    const isBranch = await this.refExists(branchRef(ref))
    if (!isBranch && (await this.refExists(`refs/remotes/${ref}`))) {
      const local = (await this.splitRemote(ref))?.branch ?? ref
      assertRef(local, 'branch')
      if (await this.refExists(branchRef(local))) await this.switchTo([local, '--'], branchRef(local))
      // O nome da local vai explícito: `--track <ref>` cortaria na primeira barra e criaria `remote/x` em `my/remote`.
      // A ref completa, a mesma conferida: pelo nome curto, uma tag `origin/x` disputaria com a remota.
      else await this.switchTo(['-b', local, '--track', `refs/remotes/${ref}`, '--'], `refs/remotes/${ref}`)
      return
    }
    await this.switchTo([ref, '--'], isBranch ? branchRef(ref) : ref)
  }

  /** A branch em que o HEAD está (`refs/heads/x`); null se destacado. */
  private async headRef(): Promise<string | null> {
    const { exitCode, stdout } = await this.git(['symbolic-ref', '-q', 'HEAD'], ONE_IS_NO)
    return exitCode === 0 ? stdout.trim() : null
  }

  /**
   * Volta para `origin` depois de uma falha em `branch`. Um hook `post-checkout` que falha faz o `checkout` sair
   * com erro depois de já ter trocado: só diz que ficou em `branch` se o HEAD continua nela.
   */
  private async returnTo(origin: string, branch: string, reason: unknown): Promise<void> {
    try {
      // Sem a conferência de junção, de propósito: a ida já recusou a junção solta no caminho do que a volta recria.
      // A que sobra é a pasta rastreada da origem (aceita), e recusar a volta deixaria a pessoa presa na outra branch.
      await this.switchTo(['--no-overwrite-ignore', origin, '--'])
    } catch {
      if ((await this.headRef()) === branchRef(branch)) throw new Error(`${reasonOf(reason)}\n${t('core.stayedOn', { branch })}`)
    }
  }

  /** Commits que só `a` tem (`ahead`) e que só `b` tem (`behind`). */
  async aheadBehind(a: string, b: string): Promise<{ ahead: number; behind: number }> {
    assertRef(a)
    assertRef(b)
    const stdout = await this.output(['rev-list', '--left-right', '--count', `${a}...${b}`, '--'])
    const [ahead, behind] = stdout.trim().split(/\s+/).map(Number)
    return { ahead, behind }
  }

  /**
   * Troca para a local de `ref` (`remoto/x`), se ainda não for a atual, busca só essa branch e junta o que veio.
   * Não é `git pull`: este puxaria do upstream de `x`, que pode ser outro remoto. Nunca força, reescreve nem
   * guarda no stash. Se o git recusar a atualização, volta para onde estava.
   */
  async checkoutAndUpdate(ref: string, mode: 'ff' | 'merge'): Promise<OperationResult> {
    assertRef(ref)
    const parts = FORBIDDEN_IN_BRANCH.test(ref) ? null : await this.splitRemote(ref)
    if (!parts) throw failure('core.invalidRef.ref', { ref })
    const { remote, branch } = parts
    assertRef(remote)
    assertRef(branch, 'branch')
    if (mode !== 'ff' && mode !== 'merge') throw failure('core.invalidRef.ref', { ref: String(mode) })

    if ((await this.operationState()).kind !== 'none') throw failure('core.operationPending')
    const current = await this.headRef()
    const origin = current ? shortBranch(current) : (await this.output(['rev-parse', 'HEAD'])).trim()
    // A volta passa a origem ao `checkout`: um HEAD adulterado com nome "-f" viraria opção e descartaria alterações.
    assertRef(origin, 'branch')
    const target = `refs/remotes/${ref}`
    // Destino explícito: num clone `--single-branch` só o FETCH_HEAD seria gravado. O `+` é só da ref de
    // rastreamento, como no refspec padrão do git; a origem é a ref completa.
    await this.git(['fetch', '--', remote, `+refs/heads/${branch}:${target}`])
    const switched = current !== branchRef(branch)
    if (switched) {
      try {
        await this.switchTo(['--no-overwrite-ignore', branch, '--'], branchRef(branch), 'round-trip')
      } catch (error) {
        // Erro que não é recusa conhecida pode vir de um hook `post-checkout`, com a troca já feita.
        if (error instanceof GitError && (await this.headRef()) === branchRef(branch)) await this.returnTo(origin, branch, error)
        throw error
      }
    }

    try {
      // `--no-overwrite-ignore` só vale em avanço rápido; no merge quem protege é esta conferência. No Windows ela roda nos
      // dois: para o git de lá uma junção é pasta comum, e o arquivo novo do remoto seria gravado através dela, fora do
      // repositório.
      if (mode === 'merge' || onWindows()) await this.assertNothingOverwritten(target)
      const how = mode === 'ff' ? ['--ff-only', '--no-overwrite-ignore'] : ['--no-edit', '--ff']
      // No merge, sem seguir pasta renomeada: o git moveria o arquivo novo do remoto para um caminho que a conferência
      // não olhou, por cima de um ignorado que estivesse lá.
      const renames = mode === 'merge' ? ['-c', 'merge.directoryRenames=false'] : []
      // Por `-c`, e não `--no-autostash`, que o git anterior ao 2.27 não conhece.
      await this.git(['-c', 'merge.autoStash=false', ...renames, 'merge', ...how, target])
    } catch (error) {
      // Só disco: distingue o conflito (fica, para resolver) da recusa (volta), sem pagar o `status` na recusa.
      if ((await this.operationState()).kind !== 'none') return this.conflictResult(error)
      const refusal = explainRefusal(error)
      if (switched) await this.returnTo(origin, branch, refusal)
      throw refusal
    }
    return succeeded(mode === 'ff' ? t('core.pullDone') : t('core.mergeDone', { ref }))
  }

  /**
   * Antes de um merge (e de um avanço rápido no Windows): o que o remoto mexeu não pode cair em cima de um arquivo
   * fora do índice, porque o merge sobrescreve um ignorado sem avisar. O que está rastreado o próprio git protege.
   * Custa 1 processo no caso comum e até 4 quando há suspeito no disco.
   */
  private async assertNothingOverwritten(target: string): Promise<void> {
    const added = await this.addedPaths(['HEAD', target])
    const { found, links } = await this.entriesOnDisk(added)
    if (found.length === 0) return
    // Sem opção de exclusão, `--others` lista os não rastreados e os ignorados. `icase`: onde o disco não diferencia
    // maiúsculas, o `Segredo.env` ignorado é o arquivo que o `segredo.env` do remoto sobrescreveria.
    const untracked = await this.listIgnoringCase(['--others'], found)
    const { loose, covered } = await this.looseLinks(links, untracked)
    if (untracked.length === 0 && loose.length === 0) return
    // Só conta o que o remoto mexeu desde a base: o que a local deixou de rastrear e o remoto não tocou fica como está.
    const remoteChanges = (await this.changedSinceBase(target, found)) ?? [...found, ...added]
    const changed = new Set(remoteChanges.flatMap(withParents))
    const counting = lowerSet(found.filter((path) => changed.has(path)))
    const remote = this.addedByRemote(added, remoteChanges)
    const linked = lowerSet(covered)
    const blocked = [
      ...untracked.filter((file) => {
        const parents = withParents(file.toLowerCase())
        // Dentro de um link que o índice cobre (junção no lugar de pasta rastreada), o ignorado só colide se o remoto
        // acrescenta o mesmo caminho: sem isso, a pasta inteira travaria o merge por causa de um `build.log` alheio.
        if (parents.slice(0, -1).some((path) => linked.has(path))) return this.collidesWithAdded(file, remote)
        return parents.some((path) => counting.has(path))
      }),
      ...loose.filter((link) => counting.has(link.toLowerCase()))
    ]
    if (blocked.length > 0) throw overwriteRefusal([...new Set(blocked)].sort())
  }

  /** Caminhos que o segundo lado de `revs` tem e o primeiro não; com `AD`, também os que só o primeiro tem. */
  private async addedPaths(revs: string[], options: string[] = [], filter: 'A' | 'AD' = 'A'): Promise<string[]> {
    const args = ['diff', ...options, ...ONLY_NAMES, `--diff-filter=${filter}`, ...revs, '--']
    return nulFields(await this.output(args))
  }

  /**
   * O que `target` mexeu, dentro de `paths`, desde a base comum com o HEAD; null quando há mais de uma base. O `diff`
   * compara com uma só e pode dar por intocado um arquivo que o merge cria: aí quem chama trata tudo como mexido. Quem
   * avisa é o próprio git; o anterior ao 2.28 não avisa (limite conhecido). O preço é recusar, com várias bases, também
   * o que a local deixou de rastrear e o outro lado não tocou: erra para o lado que não perde arquivo.
   */
  private async changedSinceBase(target: string, paths: readonly string[]): Promise<string[] | null> {
    const prefix = [LITERAL, 'diff', ...ONLY_NAMES, `HEAD...${target}`, '--']
    const results = await this.gitInBatches(prefix, paths)
    return results.some((r) => r.stderr.includes('multiple merge bases')) ? null : splitNul(results)
  }

  /**
   * Antes de uma troca de branch ou de um merge, só no Windows: para o git de lá uma junção é pasta comum, e o arquivo
   * novo de `target` seria gravado através dela, fora do repositório. Só recusa junção solta (ver `looseLinks`).
   * No `round-trip` conta também o que a volta teria de recriar; no `merge`, só o que o outro lado mexeu desde a base.
   * Custa 1 processo no caso comum.
   */
  private async assertNoLooseLinks(target: string, check: LinkCheck = 'switch'): Promise<void> {
    if (!onWindows()) return
    let written: string[]
    let merged = check === 'merge' ? target : ''
    try {
      written = await this.addedPaths(['HEAD', target], [], check === 'round-trip' ? 'AD' : 'A')
    } catch (error) {
      if (!(error instanceof GitError)) throw error
      merged = ''
      try {
        // HEAD sem commit: o índice faz de origem. Só nesse caso, porque com HEAD ele acusaria o que foi só tirado dele.
        written = await this.addedPaths([target], ['--cached', '-R'])
      } catch (failure) {
        // Falhou com um commit de verdade: é a configuração do repositório, e seguir seria não conferir.
        if (await this.isCommit(target)) throw failure
        // `target` não é um commit, e quem dá a mensagem é o git. Antes, os palpites dele na troca.
        if (check === 'merge' || check === 'tree') return
        const name = shortBranch(target)
        // Sem a branch, o git ainda pode ler o nome curto como tag ou sha.
        if (name !== target) return this.assertNoLooseLinks(name, check)
        // Com glob não é nome de branch, e o padrão abaixo casaria com refs alheias.
        if (/[*?[\\]/.test(name)) return
        // Sem local, `checkout nome` cria uma a partir da remota de mesmo nome. `**`, e não `*`: o remoto pode ter barra.
        const stdout = await this.output(['for-each-ref', '--format=%(refname)', `refs/remotes/**/${name}`])
        for (const ref of nonEmptyLines(stdout)) await this.assertNoLooseLinks(ref, check)
        return
      }
    }
    await this.assertNotThroughLink(written, merged)
  }

  /**
   * Recusa por caminhos já conhecidos. Antes de um `git apply --3way` vale em todo sistema: ele grava através de um link
   * que o índice não conhece, para fora do repositório (sem `--3way` o próprio git recusa). Fora do Windows basta o
   * disco, sem processo: recusa o link por dentro do qual algum caminho passa. No lugar do próprio arquivo ele é trocado,
   * e não seguido.
   * As outras operações só chamam no Windows, onde só a junção solta recusa. Com `merged`, o outro lado de um merge, só
   * conta o que ele mexeu desde a base.
   */
  private async assertNotThroughLink(paths: readonly string[], merged?: string): Promise<void> {
    const { links } = await this.entriesOnDisk([...new Set(paths)])
    let blocked: string[]
    if (onWindows()) blocked = (await this.looseLinks(links, [])).loose
    else {
      const crossed = new Set(foldersAbove(paths))
      blocked = links.filter((link) => crossed.has(link))
    }
    if (merged) {
      // Sem link solto a lista é vazia e nenhum processo sai.
      const changes = await this.changedSinceBase(merged, blocked)
      if (changes) {
        const changed = lowerSet(changes.flatMap(withParents))
        blocked = blocked.filter((link) => changed.has(link.toLowerCase()))
      }
    }
    if (blocked.length > 0) throw overwriteRefusal(blocked)
  }

  /**
   * Antes de uma operação que repete ou desfaz commits, só no Windows: o que eles tocam não pode passar por junção solta.
   * Conta toda mexida, não só arquivo novo, porque o conflito de modificar e apagar e o arquivo que nasce e morre nos
   * passos também vão para o disco. Numa lista, o merge conta contra o primeiro pai, como no `-m 1`. Num intervalo, contra
   * todos: o rebase que recria merges volta a árvores antigas que só essa diferença mostra (o preço é recusar a mais, e só
   * com junção solta no caminho). Um processo.
   */
  private async assertLog(revs: string[], range = false): Promise<void> {
    // Sem revisão nenhuma o `log` leria o histórico do HEAD.
    if (!onWindows() || !revs.length) return
    const args = [...TOUCHED_ARGS, '-m', ...(range ? [] : ['--first-parent', '--no-walk'])]
    const stdout = await this.output(args, { input: revs.join('\n') })
    await this.assertNotThroughLink(nulFields(stdout))
  }

  /** Antes de repetir commits sobre `onto` (null: desde a raiz): a árvore do destino e o que eles tocam. */
  private async assertReplay(onto: string | null, revs: string[], range?: boolean): Promise<void> {
    if (onto) await this.assertNoLooseLinks(onto, 'tree')
    await this.assertLog(revs, range)
  }

  /**
   * Só no Windows: o `reset --hard`, o pedido e o que o autostash e o `stash` fazem por dentro, recria o que `commit` tem e
   * o índice não, mesmo o que foi só tirado dele. Sem commit no HEAD ou com sha inválido não recusa: o git dá a
   * mensagem. Outro erro (uma chave `diff.*` inválida no repositório) sobe: engolido, deixaria passar sem conferir.
   */
  private async assertReset(commit: string): Promise<void> {
    if (!onWindows()) return
    const paths = await this.addedPaths([commit], ['--cached', '-R']).catch(async (error) => {
      if (await this.isCommit(commit)) throw error
      return []
    })
    await this.assertNotThroughLink(paths)
  }

  /**
   * Antes de retomar ou desfazer uma operação parada, só no Windows: a junção pode ter entrado no lugar de uma pasta que
   * a operação tirou do disco. Abortar e pular passam por um `reset`, continuar e pular repetem commits, e os três
   * devolvem o autostash. No rebase vale a mesma faixa conferida no começo dele, mais o que a lista trouxer de fora. A
   * recusa não prende: tirada a junção do caminho listado, a mesma ação conclui.
   */
  private async assertResume(kind: OperationState['kind'], action: 'abort' | 'skip' | 'continue'): Promise<void> {
    if (!onWindows()) return
    const dir = await this.gitDir()
    // Só sha: o conteúdo é do repositório, e o que não for sha viraria opção ou esvaziaria a lista de revisões.
    const read = async (name: string, wanted = /^[\da-f]{40,}$/): Promise<string[]> =>
      (await readText(join(dir, name))).trim().match(wanted) ?? []
    const rebase = kind === 'rebase'
    // Só uma das duas pastas do rebase existe, conforme o jeito dele.
    const state = async (name: string) => [...(await read(`rebase-merge/${name}`)), ...(await read(`rebase-apply/${name}`))]
    const [start] = rebase ? await state('orig-head') : kind === 'merge' ? [] : await read('sequencer/head')
    const revs = await (rebase ? state('autostash') : read('MERGE_AUTOSTASH'))
    // O abort de uma sequência volta ao começo dela, e não ao HEAD.
    if (action !== 'continue') await this.assertReset((action === 'abort' && start) || 'HEAD')
    if (action !== 'abort' && kind !== 'merge') {
      // Abreviado conforme o `core.abbrev`, que vai de 4 em diante.
      const todo = await read(rebase ? 'rebase-merge/git-rebase-todo' : 'sequencer/todo', /(?<=^\s*\w+ (-\w )?)[\da-f]{4,}\b/gm)
      // No `sequencer` a primeira linha é o commit parado, que o git não repete.
      revs.push(...todo.slice(rebase ? 0 : 1))
      const [onto] = rebase ? await state('onto') : []
      // Separado da lista: ela pode repetir commits que o destino já tem, e o `^` os tiraria da conta.
      if (onto) await this.assertReplay(onto, [start, `^${onto}`], true)
    }
    await this.assertLog(revs)
  }

  /** Só no Windows: o caminho pedido pode ser pasta no commit, e o git grava tudo o que há dentro. Um processo. */
  private async assertCheckout(sha: string, paths: readonly string[]): Promise<void> {
    if (!onWindows()) return
    await this.assertNotThroughLink(splitNul(await this.gitInBatches(['ls-tree', '-r', '-z', '--name-only', sha, '--'], paths)))
  }

  /**
   * O que o remoto acrescenta desde a base, em minúsculas: os caminhos do primeiro diff (o que o remoto traz e a local
   * não tem) que o segundo diff também mostra como mexidos. A local que deixou de rastrear e o remoto não tocou fica
   * de fora. `ancestors` são esses caminhos e as pastas deles, para o teste de "dentro dele".
   */
  private addedByRemote(added: readonly string[], remoteChanges: readonly string[]): { names: Set<string>; ancestors: Set<string> } {
    const changed = lowerSet(remoteChanges)
    const names = new Set(added.map((path) => path.toLowerCase()).filter((path) => changed.has(path)))
    return { names, ancestors: new Set([...names].flatMap(withParents)) }
  }

  /**
   * Um não rastreado dentro de link coberto só colide com o remoto se ele acrescenta o mesmo caminho, uma pasta-mãe
   * dele ou algo dentro dele. Em minúsculas, pelos conjuntos de `addedByRemote`: nada de comparar arquivo com arquivo.
   */
  private collidesWithAdded(file: string, remote: { names: Set<string>; ancestors: Set<string> }): boolean {
    const lower = file.toLowerCase()
    return withParents(lower).some((path) => remote.names.has(path)) || remote.ancestors.has(lower)
  }

  /**
   * Links do disco que não estão na lista de não rastreados, divididos em `covered` (o índice cobre: o próprio link
   * rastreado ou um arquivo rastreado dentro dele) e `loose` (solto). Um link rastreado o git troca sem atravessá-lo.
   * Uma junção no lugar de pasta com arquivos rastreados é pasta comum para o git do Windows; recusá-la travaria quem
   * moveu a pasta para outro disco. Um processo, e só se sobrar algum link para perguntar ao índice.
   */
  private async looseLinks(links: readonly string[], untracked: readonly string[]): Promise<{ loose: string[]; covered: string[] }> {
    const listed = lowerSet(untracked)
    const candidates = links.filter((link) => !listed.has(link.toLowerCase()))
    if (candidates.length === 0) return { loose: [], covered: [] }
    const tracked = await this.listIgnoringCase([], candidates)
    const indexed = new Set(tracked.flatMap((file) => withParents(file.toLowerCase())))
    return {
      loose: candidates.filter((link) => !indexed.has(link.toLowerCase())),
      covered: candidates.filter((link) => indexed.has(link.toLowerCase()))
    }
  }

  /** `ls-files` dos caminhos pedidos, sem diferenciar maiúsculas e sem que um nome vire padrão. */
  private async listIgnoringCase(options: string[], paths: readonly string[]): Promise<string[]> {
    const results = await this.gitInBatches(
      ['--no-literal-pathspecs', 'ls-files', '-z', ...options, '--'],
      paths.map((path) => `:(icase,literal)${path}`)
    )
    return splitNul(results)
  }

  /**
   * O que no disco está no lugar de cada caminho novo: a primeira pasta-mãe que não é pasta de verdade (arquivo ou
   * link) ou, se não houver, o próprio caminho quando existe. Não depende de ENOTDIR (o Windows responde ENOENT).
   * `links` são os de `found` que são link (símbolico ou junção). Cada pasta é conferida uma vez; o custo cresce
   * com os arquivos novos, não com o repositório. Erro de disco recusa.
   */
  private async entriesOnDisk(paths: readonly string[]): Promise<{ found: string[]; links: string[] }> {
    const look = async (path: string): Promise<'absent' | 'link' | 'folder' | 'other'> => {
      try {
        const stats = await lstat(resolveInside(this.root, path))
        // A junção do Windows aparece como link para o lstat; o teste de link vem antes do de pasta por isso.
        if (stats.isSymbolicLink()) return 'link'
        return stats.isDirectory() ? 'folder' : 'other'
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException
        if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent'
        throw overwriteRefusal([path])
      }
    }
    const folders = new Map<string, ReturnType<typeof look>>()
    const found = new Set<string>()
    const links = new Set<string>()
    const note = (path: string, kind: 'link' | 'folder' | 'other') => {
      found.add(path)
      if (kind === 'link') links.add(path)
    }
    await mapLimit(paths, DISK_CHECKS_AT_ONCE, async (path) => {
      for (const dir of foldersAbove([path])) {
        let seen = folders.get(dir)
        if (!seen) folders.set(dir, (seen = look(dir)))
        const kind = await seen
        // Link numa pasta-mãe se comporta como arquivo: o caminho novo não entra por ele.
        if (kind === 'other' || kind === 'link') note(dir, kind)
        if (kind !== 'folder') return
      }
      const kind = await look(path)
      if (kind !== 'absent') note(path, kind)
    })
    return { found: [...found].sort(), links: [...links].sort() }
  }

  private async ensureOnBranch(target: string): Promise<void> {
    assertRef(target, 'branch')
    const status = await this.status()
    if (!status.detached && status.branch === target) return
    await this.assertNoLooseLinks(branchRef(target))
    await this.git(['checkout', target, '--'])
  }

  async createBranch(name: string, startPoint?: string, checkout = false): Promise<void> {
    assertRef(name, 'branchName')
    if (startPoint) assertRef(startPoint)
    const start = startPoint ? [startPoint] : []
    if (checkout && startPoint && onWindows()) {
      // O `checkout -b` prefere a branch à tag de mesmo nome, e o `diff` prefere a tag.
      const local = branchRef(startPoint)
      await this.assertNoLooseLinks((await this.refExists(local)) ? local : startPoint, 'tree')
    }
    if (checkout) await this.git(['checkout', '-b', name, ...start, '--'])
    else await this.git(['branch', name, ...start])
  }

  async deleteBranch(name: string, force = false): Promise<void> {
    assertRef(name, 'branch')
    await this.git(['branch', force ? '-D' : '-d', name])
  }

  /**
   * Apaga uma branch no remoto (`git push --delete`); o git também remove a referência de rastreamento local
   * (`refs/remotes/<remote>/<name>`), então não há processo extra. Os dois valores vêm da interface e viram
   * argumentos separados (sem shell); a validação recusa vazio, `-` inicial, espaço e NUL, e o `--` garante que
   * nada depois dele seja lido como opção. A branch local de mesmo nome não é tocada.
   */
  async deleteRemoteBranch(remote: string, name: string): Promise<void> {
    assertRef(remote)
    assertRef(name, 'branch')
    // `heads/x`, e não o nome curto: com uma tag `x` no remoto ele é ambíguo, e sem a branch apagaria a tag. Também
    // não `refs/heads/x`: com a ref completa o git dá por apagada uma branch que não existe, em vez de avisar.
    await this.git(['push', '--delete', '--', remote, `heads/${name}`])
  }

  /** Cria uma tag; com mensagem, a tag é anotada. */
  async createTag(name: string, ref = 'HEAD', message?: string): Promise<void> {
    assertRef(name, 'tagName')
    assertRef(ref)
    const text = message?.trim()
    await this.git(text ? ['tag', '-a', name, '-m', text, ref] : ['tag', name, ref])
  }

  async deleteTag(name: string): Promise<void> {
    assertRef(name, 'tagName')
    await this.git(['tag', '-d', name])
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    assertRef(oldName, 'branch')
    assertRef(newName, 'branchName')
    await this.git(['branch', '-m', oldName, newName])
  }

  /** Converte uma falha em resultado com conflitos, quando a falha deixou conflitos para resolver. */
  private async conflictResult(error: unknown, prefix = ''): Promise<OperationResult> {
    const status = await this.status()
    const op = await this.operationState()
    if (status.conflicted.length === 0 && op.kind === 'none') throw error
    const detail = error instanceof GitError ? error.message : String(error)
    return {
      ok: false,
      message: `${prefix}${status.conflicted.length ? t('core.conflictsToResolve') : t('core.operationStopped')}\n${detail}`,
      conflicts: status.conflicted.map((f) => f.path)
    }
  }

  /**
   * Operação que pode parar em conflito. A mensagem de sucesso só é montada depois de o git terminar.
   */
  private async runOperation(args: string[], message: () => string, options?: RunOptions): Promise<OperationResult> {
    try {
      await this.git(args, options)
      return succeeded(message())
    } catch (error) {
      return this.conflictResult(error)
    }
  }

  async merge(ref: string, target?: string, noFastForward = false): Promise<OperationResult> {
    assertRef(ref)
    if (target) await this.ensureOnBranch(target)
    // Fora do `try`: a recusa não muda nada, e o `conflictResult` pagaria um `status` à toa. Limite conhecido: se a local
    // renomeou uma pasta, o git pode levar o arquivo novo do outro lado para a pasta renomeada (merge.directoryRenames),
    // caminho que a conferência não vê. Não desligamos porque mudaria o resultado do merge comum.
    await this.assertReset('HEAD')
    await this.assertNoLooseLinks(ref, 'merge')
    return this.runOperation(['merge', '--no-edit', ...(noFastForward ? ['--no-ff'] : []), ref], () => t('core.mergeDone', { ref }))
  }

  async rebase(branch: string, onto: string): Promise<OperationResult> {
    assertRef(branch, 'branch')
    assertRef(onto)
    await this.assertReset('HEAD')
    await this.assertReplay(onto, [`${onto}..${branchRef(branch)}`], true)
    // Recriando merges de uma branch que não é a atual, a árvore antiga pode ter o que ela tem e o HEAD não.
    await this.assertNoLooseLinks(branchRef(branch), 'tree')
    return this.runOperation([...SAFE_REBASE, 'rebase', onto, branch], () => t('core.rebaseDone', { branch, onto }))
  }

  // ------------------------------------------------------------ cherry-pick

  async branchCommits(source: string, target: string): Promise<BranchCommit[]> {
    assertRef(source)
    assertRef(target)
    const stdout = await this.output([
      'log',
      '--cherry-mark',
      '--right-only',
      '--no-merges',
      '--topo-order',
      NO_DECORATE,
      `--format=%m%x1f${COMMIT_FORMAT}`,
      `${target}...${source}`,
      '--'
    ])
    return logRecords(stdout).map((r) => {
      const [mark, ...fields] = r.split(FS)
      return { ...parseCommitFields(fields), alreadyApplied: mark === '=' }
    })
  }

  /**
   * Ordena commits do mais antigo para o mais novo e informa se há merges entre eles.
   * Os shas seguem pela entrada padrão (`--stdin`): uma lista grande não cabe na linha de comando.
   *
   * `--no-walk=sorted` ordena só pela data de committer e ignora `--topo-order`: com datas iguais (commits criados
   * no mesmo segundo) mantém a ordem recebida, e o filho podia ser aplicado antes do pai. Por isso o mesmo
   * `rev-list` já traz a data (`%ct`) e, só dentro de cada grupo de commits consecutivos com a mesma data, a
   * ordem é refeita pela ancestralidade. Sem empate, nenhum processo a mais.
   * Em grupo de qualquer tamanho, o pai direto (já em `parents`) ordena de graça, sem processo, em tempo linear
   * (um rebase de 21+ commits grava tudo no mesmo segundo). Só os pares sem ligação direta (ex.: o commit do
   * meio não foi selecionado) custam um `merge-base --is-ancestor`, e só em grupo de até MAX_TIED_GROUP
   * commits: o número de pares cresce com o quadrado do grupo. Acima disso esses pares mantêm a ordem
   * recebida. Nada percorre o histórico do repositório.
   */
  private async orderCommits(shas: string[]): Promise<{ ordered: string[]; parents: Map<string, string[]> }> {
    shas.forEach(assertCommit)
    const stdout = await this.output(['rev-list', '--no-walk=sorted', '--parents', '--stdin', '--format=%ct', '--'], {
      input: asLines(shas)
    })
    // Saída: "commit <sha> <pais...>" seguida de uma linha com a data, para cada commit.
    const parents = new Map<string, string[]>()
    const ordered: string[] = []
    const dates: string[] = []
    for (const line of stdout.split('\n')) {
      if (line.startsWith('commit ')) {
        const [sha, ...ps] = line.slice('commit '.length).split(' ')
        parents.set(sha, ps)
        ordered.push(sha)
      } else if (line) {
        dates.push(line)
      }
    }
    ordered.reverse()
    dates.reverse()

    const MAX_TIED_GROUP = 20
    const isAncestor = (a: string, b: string) => this.exitsZero(['merge-base', '--is-ancestor', a, b])
    // Ordena o grupo empatado: pais antes dos filhos; sem relação, mantém a ordem em que vieram.
    const sortTied = async (group: string[]): Promise<string[]> => {
      const n = group.length
      const index = new Map(group.map((sha, i) => [sha, i] as const))
      // Arestas pai -> filho. `before` (ancestral conhecido) só existe no grupo pequeno, onde as consultas acontecem.
      const children: number[][] = group.map(() => [])
      const indegree: number[] = group.map(() => 0)
      const link = (from: number, to: number) => {
        children[from].push(to)
        indegree[to]++
      }
      group.forEach((sha, j) => {
        for (const p of parents.get(sha) ?? []) {
          const i = index.get(p)
          if (i !== undefined) link(i, j)
        }
      })
      if (n <= MAX_TIED_GROUP) {
        // before[i][j]: group[i] é ancestral de group[j] (fecho dos pais diretos; n <= 20, então o custo é desprezível).
        const before = group.map(() => group.map(() => false))
        children.forEach((js, i) => js.forEach((j) => (before[i][j] = true)))
        const close = () => {
          for (let k = 0; k < n; k++)
            for (let i = 0; i < n; i++)
              if (before[i][k]) for (let j = 0; j < n; j++) if (before[k][j]) before[i][j] = true
        }
        close()
        for (let i = 0; i < n; i++) {
          for (let j = i + 1; j < n; j++) {
            if (before[i][j] || before[j][i]) continue
            if (await isAncestor(group[i], group[j])) {
              before[i][j] = true
              link(i, j)
            } else if (await isAncestor(group[j], group[i])) {
              before[j][i] = true
              link(j, i)
            } else continue
            close()
          }
        }
      }
      // Kahn estável: a fila começa na ordem recebida e cada commit liberado entra no fim. O(n + arestas).
      const queue: number[] = []
      for (let i = 0; i < n; i++) if (indegree[i] === 0) queue.push(i)
      for (let head = 0; head < queue.length; head++) {
        for (const c of children[queue[head]]) if (--indegree[c] === 0) queue.push(c)
      }
      // A relação de ancestralidade é acíclica; se sobrar algum (entrada inesperada), segue na ordem recebida.
      if (queue.length < n) {
        const placed = new Set(queue)
        for (let i = 0; i < n; i++) if (!placed.has(i)) queue.push(i)
      }
      return queue.map((i) => group[i])
    }

    for (let start = 0; start < ordered.length; ) {
      let end = start + 1
      while (end < ordered.length && dates[end] === dates[start]) end++
      if (end - start > 1) {
        const sorted = await sortTied(ordered.slice(start, end))
        sorted.forEach((sha, i) => (ordered[start + i] = sha))
      }
      start = end
    }
    return { ordered, parents }
  }

  async cherryPickCommits(target: string, shas: string[], options: CherryPickOptions = {}): Promise<OperationResult> {
    if (!shas.length) throw failure('core.selectCommit')
    const { ordered, parents } = await this.orderCommits(shas)
    await this.ensureOnBranch(target)
    await this.assertLog(ordered)
    const hasMerge = ordered.some((s) => (parents.get(s)?.length ?? 0) > 1)
    const args = ['cherry-pick']
    if (options.recordOrigin) args.push('-x')
    if (options.noCommit) args.push('--no-commit')
    if (hasMerge) args.push('-m', '1')
    try {
      // Os commits vão pela entrada padrão (`--stdin`), na ordem em que o cherry-pick os aplica: sem limite de tamanho.
      await this.git([...args, '--stdin'], { input: asLines(ordered) })
      this.cherryTotal = 0
      return succeeded(t('core.commitsApplied', { count: ordered.length, target }))
    } catch (error) {
      const result = await this.conflictResult(error)
      // O total só vale depois que o git aceitou a sequência e parou nela: uma recusa (já há operação em andamento)
      // não pode trocar o total da que está em curso.
      if (result.conflicts.length > 0 && !options.noCommit && (await this.isSequenceOf(ordered))) this.cherryTotal = ordered.length
      return result
    }
  }

  async cherryPickBranch(source: string, target: string, options: CherryPickOptions = {}): Promise<OperationResult> {
    assertRef(target, 'branch')
    // O alvo é sempre uma branch local: pela ref completa, uma tag de mesmo nome não entra na comparação.
    const commits = (await this.branchCommits(source, branchRef(target))).filter((c) => !c.alreadyApplied)
    if (!commits.length) return succeeded(t('core.nothingToApply', { target, source }))
    return this.cherryPickCommits(
      target,
      commits.map((c) => c.sha),
      options
    )
  }

  /**
   * Traz commits de outro repositório (`sourceRoot`, já aberto no GitTools) e os aplica na branch
   * atual deste. Antes de tocar em qualquer coisa confere: há branch, não há operação em andamento e
   * não há alterações pendentes. Os objetos vêm pelo fetch (ver `fetchFrom`).
   */
  async cherryPickFrom(sourceRoot: string, shas: string[], options: CherryPickOptions = {}): Promise<OperationResult> {
    if (!shas.length) throw failure('core.selectCommit')
    const { branch, unique } = await this.receiveFrom(sourceRoot, shas)
    return this.cherryPickCommits(branch, unique, options)
  }

  /** Traz arquivos de commits de outro repositório aberto para a branch atual (mesmas verificações de `cherryPickFrom`). */
  async cherryPickFilesFrom(sourceRoot: string, shas: string[], paths: string[], mode: FileApplyMode, options: PartialApplyOptions = {}): Promise<OperationResult> {
    if (!shas.length) throw failure('core.selectCommit')
    if (!paths.length) throw failure('core.selectFile')
    const { branch, unique } = await this.receiveFrom(sourceRoot, shas)
    return this.cherryPickFiles(branch, unique, paths, mode, options)
  }

  /** Traz linhas de um arquivo de um commit (ou de uma faixa de commits) de outro repositório aberto para a branch atual. */
  async cherryPickLinesFrom(sourceRoot: string, source: DiffSource, path: string, lines: LineKey[], options: PartialApplyOptions = {}): Promise<OperationResult> {
    if (source.kind !== 'commit' && source.kind !== 'range') throw failure('core.linesSourceInvalid')
    if (!lines.length) throw failure('core.noLinesSelected')
    const shas = source.kind === 'commit' ? [source.sha] : [source.from, source.to]
    const { branch } = await this.receiveFrom(sourceRoot, shas)
    return this.cherryPickLines(branch, source, path, lines, options)
  }

  /**
   * Valida os shas, confere o destino e só então busca os objetos na origem. Devolve a branch atual e os shas sem
   * repetição.
   */
  private async receiveFrom(sourceRoot: string, shas: string[]): Promise<{ branch: string; unique: string[] }> {
    shas.forEach(assertCommit)
    const unique = [...new Set(shas)]
    const branch = await this.assertReadyForForeign()
    await this.fetchFrom(sourceRoot, unique)
    return { branch, unique }
  }

  /**
   * Confere se este repositório pode receber algo de outro: está numa branch, sem operação em andamento e sem
   * alterações misturadas. Devolve a branch atual. Nada é tocado antes de a conferência passar.
   */
  private async assertReadyForForeign(): Promise<string> {
    const status = await this.status()
    if (status.detached || !status.branch) throw failure('multiRepo.targetDetached', { root: this.root })
    // Antes das alterações: com uma operação em andamento, os conflitos também deixariam o destino "sujo".
    const op = await this.operationState()
    if (op.kind !== 'none') throw failure('multiRepo.targetBusy', { root: this.root })
    // Arquivos não rastreados não impedem o cherry-pick: só o que está (ou ficaria) misturado com os commits.
    if (status.staged.length || status.conflicted.length || status.unstaged.some((f) => !f.untracked)) {
      throw failure('multiRepo.targetDirty', { root: this.root })
    }
    return status.branch
  }

  /**
   * Copia para este repositório os objetos dos `shas` do repositório `sourceRoot`. Se o git não aceitar
   * pedir commits pelo sha, cai para as refs da origem numa área temporária (`fetchByRefs`).
   */
  private async fetchFrom(sourceRoot: string, shas: string[]): Promise<void> {
    try {
      await this.fetchBySha(sourceRoot, shas)
    } catch {
      await this.fetchByRefs(sourceRoot)
    }
  }

  /** `git fetch <origem> <sha>...` em lotes. Sem criar refs: o fetch não recebe nenhum destino. */
  private async fetchBySha(sourceRoot: string, shas: string[]): Promise<void> {
    // O protocolo v2 aceita pedir qualquer objeto pelo sha; a versão é fixada para não depender do padrão do git.
    await this.gitInBatches(['-c', 'protocol.version=2', 'fetch', '--no-tags', sourceRoot], shas)
  }

  /** Plano B: traz as refs da origem para `refs/gittools-tmp/<id>/` e apaga essas refs ao fim, mesmo com erro. */
  private async fetchByRefs(sourceRoot: string): Promise<void> {
    const namespace = `refs/gittools-tmp/${randomUUID()}`
    try {
      await this.git(['fetch', '--no-tags', sourceRoot, `refs/*:${namespace}/*`])
    } finally {
      const stdout = await this.output(['for-each-ref', '--format=%(refname)', namespace])
      const refs = nonEmptyLines(stdout)
      if (refs.length) await this.git(['update-ref', '--stdin'], { input: asLines(refs.map((r) => `delete ${r}`)) })
    }
  }

  private async assertCanCommitAfter(options: PartialApplyOptions): Promise<void> {
    if (!options.commitMessage) return
    const status = await this.status()
    if (status.staged.length || status.conflicted.length) {
      throw failure('core.stagedChangesExist')
    }
  }

  async cherryPickFiles(
    target: string,
    shas: string[],
    paths: string[],
    mode: FileApplyMode,
    options: PartialApplyOptions = {}
  ): Promise<OperationResult> {
    if (!shas.length) throw failure('core.selectCommit')
    if (!paths.length) throw failure('core.selectFile')
    const { ordered, parents } = await this.orderCommits(shas)
    await this.ensureOnBranch(target)
    await this.assertCanCommitAfter(options)

    if (mode === 'version') {
      const newest = ordered[ordered.length - 1]
      // Uma só consulta (`cat-file --batch-check`, uma linha por caminho) em vez de um processo por arquivo.
      const found = await this.output(['cat-file', '--batch-check'], {
        input: asLines(paths.map((p) => `${newest}:${p}`))
      })
      const answers = found.split('\n')
      const present: string[] = []
      const removed: string[] = []
      paths.forEach((path, i) => ((answers[i] ?? '').endsWith(' missing') ? removed : present).push(path))
      await this.assertCheckout(newest, present)
      await this.gitPaths([LITERAL, 'checkout', newest], present, true)
      await this.gitPaths([LITERAL, 'rm', '-q', '--ignore-unmatch'], removed, false)
    } else {
      // Todos os patches antes do primeiro `apply`: eles podem gravar caminhos que não foram pedidos (os de dentro de um
      // que é pasta no commit), e a recusa tem de vir antes de qualquer gravação.
      const patches: string[] = []
      for (const sha of ordered) {
        patches.push(await this.patchForPaths(parents.get(sha)?.[0] ?? (await this.emptyTree()), sha, paths))
      }
      await this.assertNotThroughLink(patches.flatMap((patch) => parseDiff(patch).map((file) => file.path)))
      for (const [i, sha] of ordered.entries()) {
        const patch = patches[i]
        if (!patch.trim()) continue
        try {
          await this.git(['apply', '--3way', '--whitespace=nowarn', '-'], { input: patch })
        } catch (error) {
          const left = ordered.length - i - 1
          return this.conflictResult(
            error,
            `${t('core.conflictApplying', { sha: sha.slice(0, 8) })}${left ? ` ${t('core.commitsNotApplied', { count: left })}` : ''} `
          )
        }
      }
    }

    const key = mode === 'version' ? 'core.filesCopied' : 'core.filesApplied'
    return this.commitOrLeaveStaged(() => t(key, { target }), options)
  }

  /** Fecha um cherry-pick parcial: cria o commit, se há mensagem, e diz o que ficou feito. */
  private async commitOrLeaveStaged(summary: () => string, { commitMessage }: PartialApplyOptions): Promise<OperationResult> {
    if (commitMessage) await this.commit(commitMessage)
    return succeeded(`${summary()} ${t(commitMessage ? 'core.commitCreated' : 'core.leftStaged')}`)
  }

  async cherryPickLines(
    target: string,
    source: DiffSource,
    path: string,
    lines: LineKey[],
    options: PartialApplyOptions = {}
  ): Promise<OperationResult> {
    if (source.kind !== 'commit' && source.kind !== 'range') throw failure('core.linesSourceInvalid')
    await this.ensureOnBranch(target)
    await this.assertCanCommitAfter(options)
    const result = await this.applyLines(source, path, lines, 'apply')
    if (!result.ok) return result
    return this.commitOrLeaveStaged(() => t('core.linesAppliedTo', { count: lines.length, target }), options)
  }

  // --------------------------------------------- conflitos e operações

  async resolveConflict(path: string, resolution: ConflictResolution): Promise<void> {
    try {
      if (resolution !== 'resolved') await this.git(['checkout', `--${resolution}`, '--', path])
      await this.git(['add', '--', path])
    } catch (error) {
      // O lado escolhido removeu o arquivo: resolver = remover.
      if (error instanceof GitError && /does not have (our|their) version/.test(error.message)) {
        await this.git(['rm', '-q', '--', path])
      } else throw error
    }
  }

  /**
   * Resolve vários arquivos em conflito de uma vez, em lotes de CONFLICT_BATCH caminhos. Um arquivo que falha
   * não interrompe os demais: o resultado diz quantos foram resolvidos e o motivo de cada falha.
   * A semântica de ours/theirs é a de resolveConflict (estágios 2 = HEAD e 3 = que entra).
   */
  async resolveConflicts(paths: string[], resolution: ConflictResolution): Promise<BulkResolutionResult> {
    const stages = await this.unmergedStages()
    const unique = [...new Set(paths)]
    const errors = new Map<string, string>()
    let todo = unique.filter((p) => stages.has(p))

    // Marcar como resolvido com marcadores no texto deixaria <<<<<<< no commit: esses arquivos ficam de fora.
    if (resolution === 'resolved') {
      const ready: string[] = []
      for (const path of todo) {
        try {
          if (await this.hasConflictMarkers(path)) errors.set(path, t('conflictBulk.hasMarkers'))
          else ready.push(path)
        } catch (error) {
          errors.set(path, reasonOf(error))
        }
      }
      todo = ready
    }

    for (let i = 0; i < todo.length; i += CONFLICT_BATCH) {
      const batch = todo.slice(i, i + CONFLICT_BATCH)
      try {
        await this.applyBulkResolution(batch, resolution, stages)
      } catch {
        // Um caminho problemático não pode derrubar o lote: tenta um a um para descobrir quais falham.
        for (const path of batch) {
          try {
            await this.applyBulkResolution([path], resolution, stages)
          } catch (error) {
            errors.set(path, reasonOf(error))
          }
        }
      }
    }

    // O resultado vem do estado final do índice: o que ainda está em conflito conta como falha.
    const after = await this.unmergedStages()
    const result: BulkResolutionResult = { resolved: 0, failed: [] }
    for (const path of unique) {
      if (!stages.has(path)) result.failed.push({ path, message: t('conflictBulk.notConflicted') })
      else if (after.has(path)) result.failed.push({ path, message: errors.get(path) ?? t('conflictBulk.stillConflicted') })
      else result.resolved++
    }
    return result
  }

  /** Arquivos em conflito no índice e os estágios de cada um (1 = ancestral, 2 = HEAD, 3 = que entra). */
  private async unmergedStages(): Promise<Map<string, Set<number>>> {
    const stdout = await this.output(['ls-files', '-u', '-z'])
    const stages = new Map<string, Set<number>>()
    for (const entry of stdout.split('\0')) {
      // Formato de cada entrada: "<modo> <objeto> <estágio>\t<caminho>"
      const tab = entry.indexOf('\t')
      if (tab < 0) continue
      const path = entry.slice(tab + 1)
      const set = stages.get(path) ?? new Set<number>()
      set.add(Number(entry.slice(0, tab).split(' ')[2]))
      stages.set(path, set)
    }
    return stages
  }

  /** Aplica a resolução a um lote de caminhos que estão em conflito (mesma regra de resolveConflict). */
  private async applyBulkResolution(paths: string[], resolution: ConflictResolution, stages: Map<string, Set<number>>): Promise<void> {
    const marking = resolution === 'resolved'
    const stage = resolution === 'ours' ? 2 : 3
    const withSide = paths.filter((p) => marking || stages.get(p)?.has(stage))
    // O lado escolhido removeu o arquivo: resolver = remover.
    const withoutSide = paths.filter((p) => !withSide.includes(p))
    if (withSide.length) {
      if (!marking) await this.git(['checkout', `--${resolution}`, '--', ...withSide])
      await this.git(['add', '--', ...withSide])
    }
    if (withoutSide.length) await this.git(['rm', '-q', '--ignore-unmatch', '--', ...withoutSide])
  }

  /** O arquivo ainda tem marcadores <<<<<<< no início de uma linha. Arquivo ausente conta como sem marcadores. */
  private async hasConflictMarkers(path: string): Promise<boolean> {
    const text = await readText(await resolveInsideReal(this.root, path))
    return /^<{7}(?: |$)/m.test(text)
  }

  async continueOperation(): Promise<OperationResult> {
    const [op, status] = await Promise.all([this.operationState(), this.status()])
    if (status.conflicted.length) throw failure('core.stillConflicts')
    const commands: Record<string, string[]> = {
      'cherry-pick': ['cherry-pick', '--continue'],
      revert: ['revert', '--continue'],
      rebase: ['rebase', '--continue'],
      merge: ['commit', '--no-edit']
    }
    const command = commands[op.kind]
    if (!command) throw failure('core.noOperation')
    await this.assertResume(op.kind, 'continue')
    return this.runOperation(command, () => t('core.operationDone'))
  }

  async skipOperation(): Promise<OperationResult> {
    const op = await this.operationState()
    if (op.kind === 'none' || op.kind === 'merge') throw failure('core.cannotSkip')
    await this.assertResume(op.kind, 'skip')
    return this.runOperation([op.kind, '--skip'], () => t('core.commitSkipped'))
  }

  async abortOperation(): Promise<void> {
    const op = await this.operationState()
    if (op.kind === 'none') {
      // Conflitos de um "git apply --3way" não deixam operação registrada: volta ao HEAD.
      const status = await this.status()
      if (status.conflicted.length) {
        await this.gitPaths(['checkout', 'HEAD'], status.conflicted.map((f) => f.path), true)
        return
      }
      throw failure('core.noOperation')
    }
    await this.assertResume(op.kind, 'abort')
    await this.git([op.kind, '--abort'])
  }

  // --------------------------------------------------------------- histórico

  async revertCommit(sha: string): Promise<OperationResult> {
    const { parents } = await this.orderCommits([sha])
    const isMerge = ([...parents.values()][0]?.length ?? 0) > 1
    await this.assertLog([sha])
    return this.runOperation(['revert', '--no-edit', ...(isMerge ? ['-m', '1'] : []), sha], () => t('core.reverted', { sha: sha.slice(0, 8) }))
  }

  async resetTo(sha: string, mode: 'soft' | 'mixed' | 'hard'): Promise<void> {
    assertCommit(sha)
    if (mode === 'hard') await this.assertReset(sha)
    await this.git(['reset', `--${mode}`, sha, '--'])
  }

  // ----------------------------------------------------------------- remotos

  async fetch(): Promise<string> {
    const { stderr, stdout } = await this.git(['fetch', '--all', '--prune'])
    return (stderr || stdout).trim() || t('core.fetchDone')
  }

  async pull(): Promise<OperationResult> {
    if (onWindows()) {
      // O `pull` abaixo busca outra vez, porque refazer à mão o merge ou o rebase dele divergiria da configuração do
      // usuário. Limite: o que o servidor publicar entre as duas buscas não é conferido.
      try {
        // `--no-all`: com `fetch.all`, o `FETCH_HEAD` começaria por outro remoto.
        await this.git(['fetch', '--no-all'])
      } catch (error) {
        return this.conflictResult(error)
      }
      // O autostash vale nos dois modos. No rebase vale a árvore inteira do destino mais os commits locais repetidos; no
      // merge, só o que o outro lado mexeu. Qual dos dois é só se pergunta quando há suspeito.
      await this.assertReset('HEAD')
      try {
        await this.assertReplay('FETCH_HEAD', ['FETCH_HEAD..HEAD'], true)
      } catch (error) {
        const branch = shortBranch((await this.headRef()) ?? '')
        const config = await this.output(['config', '--get-regexp', 'rebase$'], ONE_IS_NO)
        // O `true` do fim só sobra como valor na chave escrita sem valor, que é verdadeira.
        const values = new Map(nonEmptyLines(config).map((line) => `${line} true`.split(' ') as [string, string]))
        // A chave da branch vence a geral, e o último valor lido é o que vale.
        const rebase = values.get(`branch.${branch}.rebase`) ?? values.get('pull.rebase') ?? ''
        // As formas de falso do git; vazio e sem chave também são merge.
        if (!/^(false|no|off|0)?$/i.test(rebase)) throw error
        await this.assertNoLooseLinks('FETCH_HEAD', 'merge')
      }
      // Com mais de uma `branch.<nome>.merge` o `pull` junta todas, e o nome `FETCH_HEAD` só diz a primeira.
      const fetched = await readFile(join(await this.gitDir(), 'FETCH_HEAD'), 'utf8')
      const heads = nonEmptyLines(fetched).filter((line) => !line.includes('\tnot-for-merge\t'))
      for (const line of heads.slice(1)) await this.assertNoLooseLinks(line.split('\t')[0], 'merge')
    }
    return this.runOperation([...SAFE_REBASE, 'pull', '--no-edit'], () => t('core.pullDone'))
  }

  /** Remotes configurados, com a URL de buscar e a de enviar (que pode ser diferente). */
  async remotes(): Promise<RemoteInfo[]> {
    const stdout = await this.output(['remote', '-v'])
    const byName = new Map<string, RemoteInfo>()
    for (const line of stdout.split('\n')) {
      const match = /^(\S+)\t(.*) \((fetch|push)\)$/.exec(line)
      if (!match) continue
      const [, name, url, kind] = match
      const info = byName.get(name) ?? { name, fetchUrl: '', pushUrl: '', pushUrls: [], customPush: false }
      if (kind === 'fetch') info.fetchUrl = url
      // O git escreve uma linha "(push)" por URL de envio: guarda todas, sem repetir.
      else if (!info.pushUrls.includes(url)) info.pushUrls.push(url)
      byName.set(name, info)
    }
    // Quais remotes têm URL de envio própria (sem ela, o git mostra a URL de baixar como a de enviar).
    const custom = new Set<string>()
    // A `url`, que todo remoto tem, entra na consulta só para ela sair com 0 quando não há `pushurl`: sair com 1 conta
    // como comando com erro no roteiro de ponta a ponta. O código 1 fica aceito para o repositório sem remoto.
    const configured = await this.git(['config', '--get-regexp', '^remote\\..*\\.(push)?url$'], ONE_IS_NO).catch(() => ({ stdout: '' }))
    for (const line of configured.stdout.split('\n')) {
      const key = /^remote\.(.+)\.pushurl\s/i.exec(line)
      if (key) custom.add(key[1])
    }
    for (const info of byName.values()) {
      info.pushUrl = info.pushUrls[0] ?? info.fetchUrl
      info.customPush = custom.has(info.name)
    }
    return [...byName.values()]
  }

  /**
   * Acrescenta uma URL de envio ao remote (o push passa a ir para todas). Na primeira vez, a URL de baixar vira
   * também uma URL de envio, para o push continuar indo para ela.
   */
  async addRemoteUrl(name: string, url: string): Promise<void> {
    const { clean, remote } = await this.findRemote(name, url)
    if (remote.pushUrls.includes(clean.url)) throw failure('remotes.urlExists', { url: clean.url })
    // O git não faz isso sozinho: a primeira URL de envio acrescentada passaria a ser a única, e o push deixaria de ir para a de baixar.
    if (!remote.customPush) await this.changePushUrl('--add', clean.name, remote.fetchUrl)
    await this.changePushUrl('--add', clean.name, clean.url)
  }

  /** Tira uma URL de envio do remote. Quando sobra só a de baixar, o remote volta ao comportamento padrão. */
  async removeRemoteUrl(name: string, url: string): Promise<void> {
    const { clean, remote } = await this.findRemote(name, url)
    if (!remote.customPush || !remote.pushUrls.includes(clean.url)) throw failure('remotes.urlMissing', { url: clean.url })
    // O `--delete` lê a URL como expressão regular estendida e sem âncora: sem escapar e ancorar, `C:\...` não casa e
    // uma URL levaria junto as que começam por ela.
    await this.changePushUrl('--delete', clean.name, `^${clean.url.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$`)
  }

  /** O remote configurado com este nome; `clean` é o nome e a URL já validados. */
  private async findRemote(name: string, url: string): Promise<{ clean: { name: string; url: string }; remote: RemoteInfo }> {
    const clean = checkRemote(name, url)
    const remote = (await this.remotes()).find((r) => r.name === clean.name)
    if (!remote) throw failure('remotes.notFound', { name: clean.name })
    return { clean, remote }
  }

  private async changePushUrl(change: '--add' | '--delete', name: string, url: string): Promise<void> {
    await this.git(['remote', 'set-url', change, '--push', '--', name, url])
  }

  async addRemote(name: string, url: string, fetchNow = false): Promise<string> {
    const clean = checkRemote(name, url)
    await this.git(['remote', 'add', ...(fetchNow ? ['-f'] : []), '--', clean.name, clean.url])
    return clean.name
  }

  async setRemoteUrl(name: string, url: string): Promise<void> {
    const clean = checkRemote(name, url)
    await this.git(['remote', 'set-url', '--', clean.name, clean.url])
  }

  async renameRemote(name: string, newName: string): Promise<void> {
    const clean = checkRemote(name, 'x')
    const next = checkRemote(newName, 'x')
    await this.git(['remote', 'rename', '--', clean.name, next.name])
  }

  async removeRemote(name: string): Promise<void> {
    await this.git(['remote', 'remove', '--', checkRemote(name, 'x').name])
  }

  /**
   * Envia uma branch (a atual, ou `options.branch` sem precisar de checkout). Sem `remote`, usa o
   * upstream dela (ou o origin, ou o primeiro remote, na primeira vez). `options.force` força o envio.
   */
  async push(remote?: string, options: PushOptions = {}): Promise<string> {
    const flags = options.force === 'force' ? ['--force'] : options.force === 'lease' ? ['--force-with-lease'] : []
    const current = await this.status()
    const branch = options.branch ?? current.branch
    if (!branch) throw failure('core.pushNeedsBranch')
    assertRef(branch, 'branch')
    const branches = options.branch ? await this.branches() : []
    const info = branches.find((b) => !b.remote && b.name === branch)
    if (options.branch && !info) throw failure('core.pushNeedsBranch')
    const upstream = options.branch ? (info?.upstream ?? null) : current.upstream
    // Ref completa: com uma tag de mesmo nome, aqui ou no remoto, o nome curto é ambíguo e o git recusa o envio.
    const source = info?.fullRef ?? branchRef(branch)
    let args: string[]
    if (remote) {
      args = ['push', '-u', ...flags, '--', checkRemote(remote, 'x').name, source]
    } else if (!upstream) {
      const stdout = await this.output(['remote'])
      const remotes = nonEmptyLines(stdout)
      if (!remotes.length) throw failure('core.noRemotes')
      const first = remotes.includes('origin') ? 'origin' : remotes[0]
      args = ['push', '-u', ...flags, '--', first, source]
    } else if (options.branch) {
      // Outra branch que não a atual: o `git push` sem argumentos só serve para a atual.
      // A remota lida já diz o remoto e a branch de lá, mesmo quando o nome dela não é `<remoto>/<branch>`.
      const tracked = branches.find((b) => b.remote && b.name === upstream)
      const parts = tracked?.remote
        ? { remote: tracked.remote, branch: tracked.fullRef.slice(`refs/remotes/${tracked.remote}/`.length) }
        : await this.splitRemote(upstream)
      // Upstream sem remoto (outra branch local): não há para onde enviar.
      if (!parts) throw failure('core.invalidRef.ref', { ref: upstream })
      args = ['push', ...flags, '--', parts.remote, `${source}:refs/heads/${parts.branch}`]
    } else {
      args = ['push', ...flags]
    }
    const { stderr, stdout } = await this.git(args)
    return (stderr || stdout).trim() || t('core.pushDone')
  }

  // ------------------------------------------------------------------- stash

  async stash(message?: string): Promise<void> {
    await this.assertReset('HEAD')
    await this.git(['stash', 'push', '--include-untracked', ...(message ? ['-m', message] : [])])
  }

  async stashApply(index: number, pop = false): Promise<OperationResult> {
    const stash = `stash@{${Number(index)}}`
    // O terceiro pai guarda os não rastreados e pode não existir. O commit do índice não vai para o disco.
    await this.assertLog([stash, `${stash}^3`])
    return this.runOperation(['stash', pop ? 'pop' : 'apply', stash], () => (pop ? t('core.stashPopped') : t('core.stashApplied')))
  }

  async stashDrop(index: number): Promise<void> {
    await this.git(['stash', 'drop', `stash@{${Number(index)}}`])
  }

  // ---------------------------------------------------- editor de conflitos

  async conflictDetails(path: string): Promise<ConflictDetails> {
    // Antes de qualquer leitura: "../", caminho absoluto e pasta-link para fora são recusados, como nos demais métodos
    // de arquivo. O link do próprio arquivo não é seguido: ele não é arquivo comum, então `working` fica null (abaixo).
    const full = await resolveInsideParent(this.root, path)
    const stage = async (n: number) => {
      const { stdout, exitCode } = await this.git(['show', `:${n}:${path}`], { okExitCodes: [0, 128] })
      return exitCode === 0 ? stdout : null
    }
    const [base, ours, theirs] = await Promise.all([stage(1), stage(2), stage(3)])
    // Arquivo de trabalho só é lido se for arquivo comum e couber no teto do editor (o mesmo de readFile).
    // Acima do teto, ou se não for arquivo comum (pasta, link), o conteúdo fica de fora. `tooLarge` separa o caso
    // do teto: a tela oferece manter um lado ou abrir no editor, em vez de dizer que o arquivo não pôde ser lido.
    const info = await lstat(full).catch(() => null)
    const tooLarge = info?.isFile() === true && info.size > EDITABLE_MAX_BYTES
    const buffer = info?.isFile() === true && !tooLarge ? await readRegularFile(full).catch(() => null) : null
    const working = buffer ? buffer.toString('utf8') : null
    const binary = (!!buffer && isBinary(buffer)) || [base, ours, theirs].some((t) => t?.includes('\0'))
    return { path, base, ours, theirs, working, binary, tooLarge }
  }

  /** Grava o conteúdo resolvido de um arquivo em conflito e marca como resolvido. */
  async saveConflictResolution(path: string, content: string): Promise<void> {
    const full = await resolveInsideReal(this.root, path)
    await writeFile(full, content, 'utf8')
    await this.git(['add', '--', path])
  }

  // ------------------------------------------------------------- comparação

  async compare(from: string, to: string, sinceMergeBase = false): Promise<Comparison> {
    assertRef(from)
    assertRef(to)
    const { stdout: mb, exitCode } = await this.git(['merge-base', from, to], ONE_IS_NO)
    const mergeBase = exitCode === 0 ? mb.trim() : null
    const [onlyFrom, onlyTo, files] = await Promise.all([
      this.log({ ref: `${to}..${from}`, limit: 300 }),
      this.log({ ref: `${from}..${to}`, limit: 300 }),
      this.filesBetween(sinceMergeBase && mergeBase ? mergeBase : from, to)
    ])
    return { from, to, mergeBase, onlyFrom, onlyTo, files }
  }

  // ---------------------------------------------- arquivos, blame e histórico

  async listFiles(): Promise<string[]> {
    const stdout = await this.output(['ls-files', '-z'])
    return nulFields(stdout)
  }

  async readFile(path: string): Promise<FileContent> {
    const full = await resolveInsideReal(this.root, path)
    const info = await lstat(full)
    if (!info.isFile()) throw failure('core.notAFile', { path })
    const file: FileContent = { path, content: null, binary: false, tooLarge: false, size: info.size }
    if (info.size > EDITABLE_MAX_BYTES) return { ...file, tooLarge: true }
    const buffer = await readRegularFile(full)
    if (isBinary(buffer)) return { ...file, binary: true }
    return { ...file, content: buffer.toString('utf8') }
  }

  async writeFile(path: string, content: string): Promise<void> {
    const full = await resolveInsideReal(this.root, path)
    // Só reescreve arquivos que já existem: o editor embutido não cria arquivos nem segue atalhos para fora da pasta.
    const info = await lstat(full)
    if (!info.isFile()) throw failure('core.notAFile', { path })
    await writeFile(full, content, 'utf8')
  }

  // ------------------------------------------------------------ dashboards

  /**
   * Chave que muda sempre que o resultado de `analytics(options)` mudaria. Custa um único processo git
   * (`show-ref --head` no escopo 'all'), para que o cache acerte sem ler o log inteiro. Quem chama usa
   * `hasHead` em `analytics(options, { hasHead })` e não repete o `rev-parse`.
   */
  async analyticsKey(options: AnalyticsOptions = {}): Promise<{ key: string; hasHead: boolean }> {
    const scope = analyticsScope(options)
    const limit = analyticsLimit(options)
    if (scope === 'head') {
      const { stdout, exitCode } = await this.git(VERIFY_HEAD, ONE_IS_NO)
      const sha = exitCode === 0 ? stdout.trim() : ''
      return { key: analyticsHash(['head', String(limit), sha]), hasHead: sha !== '' }
    }
    // `show-ref --head` lista HEAD (com o sha) quando ele resolve, e todas as refs numa só leitura. Sai 1,
    // sem nada na saída, quando não há ref alguma; isso não é erro.
    const stdout = await this.output(['show-ref', '--head'], ONE_IS_NO)
    let headSha = ''
    const refs: string[] = []
    for (const line of stdout.split('\n')) {
      const at = line.indexOf(' ')
      if (at === -1) continue
      const name = line.slice(at + 1)
      if (name === 'HEAD') headSha = line.slice(0, at)
      // Refs fora de heads/remotes/tags (stash, notes, outras) não mudam o que o log lê: ignoradas para
      // que criar um stash ou uma nota não invalide o cache.
      else if (ANALYTICS_REF_PREFIXES.some((p) => name.startsWith(p))) refs.push(line)
    }
    // A ordem em que o git lista as refs não é garantida; ordenar evita uma chave diferente à toa.
    refs.sort()
    return { key: analyticsHash(['all', String(limit), headSha, ...refs]), hasHead: headSha !== '' }
  }

  /**
   * `known` é o resultado de `analyticsKey` já feito pelo chamador: com ele, o `rev-parse` do HEAD não se
   * repete. Sem ele, o método consulta o HEAD sozinho, como antes.
   */
  async analytics(options: AnalyticsOptions = {}, known?: { hasHead: boolean }): Promise<Analytics> {
    const scope = analyticsScope(options)
    const limit = analyticsLimit(options)
    const generatedAt = Date.now()
    const hasHead = known
      ? known.hasHead
      : await this.exitsZero(VERIFY_HEAD)
    const args = ['log', NO_DECORATE, '--no-renames', '--numstat', `--format=${ANALYTICS_FORMAT}`, '--date-order', `-n${limit + 1}`]
    if (scope === 'all') args.push(...allRefs(hasHead))
    else if (hasHead) args.push('HEAD')
    else return { scope, commits: [], paths: [], truncated: false, tree: [], generatedAt }
    args.push('--')
    // Dashboards leem milhares de commits e não têm pressa: prioridade baixa deixa a fila para a interface.
    const stdout = await this.output(args, { priority: 'low' })
    const records = stdout.split(RS).filter((r) => r.trim())
    const truncated = records.length > limit
    const pathIndex = new Map<string, number>()
    const paths: string[] = []
    const commits: AnalyticsCommit[] = []
    // A conversão é síncrona e, com 20 mil commits, leva dezenas de milissegundos: sem pausas, a janela e o IPC
    // ficam travados todo esse tempo. A ordem e os campos não mudam; só há uma pausa a cada lote.
    let converted = 0
    for (const record of records.slice(0, limit)) {
      if (++converted % ANALYTICS_YIELD_EVERY === 0) await yieldToLoop()
      const end = record.indexOf(GS)
      const head = (end === -1 ? record : record.slice(0, end)).replace(/^\n/, '').split(FS)
      const numstat = end === -1 ? '' : record.slice(end + 1)
      if (head.length < 11) continue
      const [sha, parents, author, email, committer, committerEmail, at, ct, subject, decoration] = head
      const body = head.slice(10).join(FS)
      const { text, signedOff, coAuthors } = splitTrailers(body)
      const files: [number, number, number][] = []
      for (const line of numstat.split('\n')) {
        const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line)
        if (!m) continue
        let index = pathIndex.get(m[3])
        if (index === undefined) {
          index = paths.length
          paths.push(m[3])
          pathIndex.set(m[3], index)
        }
        files.push(m[1] === '-' ? [index, -1, -1] : [index, Number(m[1]), Number(m[2])])
      }
      commits.push({
        sha,
        parents: parents.trim() ? parents.trim().split(' ').length : 0,
        author,
        email,
        committer,
        committerEmail,
        time: Number(at) * 1000,
        commitTime: Number(ct) * 1000,
        subject,
        bodyLength: text.length,
        signedOff,
        coAuthors,
        tags: decoration
          .split(', ')
          .filter((d) => d.startsWith('tag: '))
          .map((d) => d.slice(5)),
        files
      })
    }
    return { scope, commits, paths, truncated, tree: hasHead ? await this.treeSizes() : [], generatedAt }
  }

  /** Arquivos da versão atual com o tamanho em bytes (não segue submódulos). */
  private async treeSizes(): Promise<{ path: string; size: number }[]> {
    const stdout = await this.output(['ls-tree', '-r', '-l', '-z', 'HEAD'])
    const out: { path: string; size: number }[] = []
    for (const entry of stdout.split('\0')) {
      const m = /^\d+ blob [0-9a-f]+\s+(\d+)\t(.+)$/s.exec(entry)
      if (m) out.push({ path: m[2], size: Number(m[1]) })
      if (out.length >= ANALYTICS_TREE_LIMIT) break
    }
    return out
  }

  async blame(path: string, rev?: string): Promise<BlameResult> {
    if (rev) assertRef(rev)
    const stdout = await this.output(['blame', '--porcelain', ...(rev ? [rev] : []), '--', path])
    return parseBlame(path, stdout)
  }

  async fileHistory(path: string, limit = 300): Promise<FileHistoryEntry[]> {
    const stdout = await this.output([
      'log',
      '--follow',
      NO_DECORATE,
      `-n${limit}`,
      `--format=%x1e${COMMIT_FORMAT.replace('%x1e', '')}`,
      '--name-only',
      '--',
      path
    ])
    // Linhas adicionadas/removidas no arquivo em cada commit (o --follow acompanha renomeações).
    const numstat = await this.output(['log', '--follow', `-n${limit}`, '--format=%x1e%H', '--numstat', '--', path])
    const stats = new Map<string, LineStats>()
    for (const record of numstat.split(RS)) {
      const [sha, ...lines] = record.trim().split('\n')
      const m = lines.map((l) => /^(-|\d+)\t(-|\d+)\t/.exec(l)).find(Boolean)
      if (sha && m) stats.set(sha, lineStats(m[1], m[2]))
    }
    const entries: FileHistoryEntry[] = []
    let currentPath = path
    for (const record of stdout.split(RS)) {
      if (!record.trim()) continue
      const [header, ...rest] = record.split('\n')
      const name = rest.map((l) => l.trim()).find(Boolean)
      if (name) currentPath = name
      const commit = parseCommitFields(header.split(FS))
      entries.push({ ...commit, ...stats.get(commit.sha), path: currentPath })
    }
    // O --follow lista do mais novo ao mais antigo: o nome do commit seguinte é o de antes da renomeação.
    // Sem processo git a mais.
    for (let i = 0; i < entries.length - 1; i++) {
      if (entries[i + 1].path !== entries[i].path) entries[i].oldPath = entries[i + 1].path
    }
    return entries
  }

  /** Volta um arquivo para a versão que ele tinha num commit (fica no stage). */
  async restoreFile(sha: string, path: string): Promise<void> {
    assertCommit(sha)
    await this.assertCheckout(sha, [path])
    await this.git([LITERAL, 'checkout', sha, '--', path])
  }

  /**
   * Põe um arquivo, na pasta de trabalho E no stage, como estava em `sha` (`which: 'this'`) ou no pai dele
   * (`'before'`, em que um arquivo renomeado usa o nome antigo `oldPath`). Arquivo que não existe nessa versão
   * (adicionado pelo commit, no "before"; removido por ele, no "this") é removido do stage e do disco.
   * Com alteração local no arquivo e sem `overwrite`, não toca em nada e devolve 'dirty' para a interface confirmar.
   * No máximo 3 processos git: `ls-tree`, `status` e `restore`/`rm` (o `status` some com `overwrite`).
   */
  async restoreFileFromCommit(
    sha: string,
    path: string,
    which: 'this' | 'before',
    oldPath?: string,
    overwrite = false
  ): Promise<'restored' | 'dirty'> {
    assertCommit(sha)
    // Tudo é validado antes do primeiro processo git: o caminho vem da interface e vira pathspec.
    const paths = [path, ...(oldPath === undefined ? [] : [oldPath])]
    for (const p of paths) await this.assertPathInside(p)
    const rev = which === 'this' ? sha : `${sha}^`
    const target = which === 'before' ? (oldPath ?? path) : path

    let exists: boolean
    try {
      exists = (await this.output([LITERAL, 'ls-tree', '-z', '--name-only', rev, '--', target])) !== ''
    } catch (error) {
      // sha inválido e commit raiz dão o mesmo erro no `ls-tree`; só no segundo caso o sha em si é válido.
      if (which === 'before' && await this.isCommit(sha))
        throw failure('core.rootCommitNoParent')
      throw error
    }

    if (!overwrite) {
      // Renomeado, no "before": o nome antigo vai ser recriado e o novo continua lá; alteração em qualquer um conta.
      const local = target === path ? [target] : [target, path]
      const stdout = await this.output([LITERAL, 'status', '--porcelain=v1', '-z', '--', ...local])
      if (stdout !== '') return 'dirty'
    }

    if (exists) await this.git([LITERAL, 'restore', `--source=${rev}`, '--staged', '--worktree', '--', target])
    else await this.git([LITERAL, 'rm', '-f', '-q', '--ignore-unmatch', '--', target])
    return 'restored'
  }

  /** Caminho relativo, dentro do repositório (inclusive pela pasta-mãe real) e que não é a própria raiz. */
  private async assertPathInside(p: string): Promise<void> {
    if (!p || p.includes('\0') || isAbsolute(p)) throw failure('main.outsideRepository')
    // Raiz (`.`) viraria um pathspec que restaura o repositório inteiro.
    if ((await resolveInsideParent(this.root, p)) === resolve(this.root)) throw failure('main.outsideRepository')
  }

  // ------------------------------------------------------ rebase interativo

  async rebasePlan(fromSha: string): Promise<RebasePlan> {
    assertCommit(fromSha)
    const status = await this.status()
    if (!status.branch) throw failure('core.rebaseNeedsBranch')
    const inBranch = await this.exitsZero(['merge-base', '--is-ancestor', fromSha, 'HEAD'])
    if (!inBranch) throw failure('core.commitNotInBranch', { sha: fromSha.slice(0, 8), branch: status.branch })
    const stdout = await this.output(['rev-list', '--parents', '-n1', fromSha, '--'])
    const base = stdout.trim().split(' ')[1] ?? null
    const range = base ? `${base}..HEAD` : 'HEAD'
    const merges = await this.output(['rev-list', '--merges', '--count', range, '--'])
    const commits = (await this.log({ ref: range, limit: 1000 })).filter((c) => c.parents.length <= 1).reverse()
    return { base, commits, hasMerges: Number(merges.trim()) > 0 }
  }

  async interactiveRebase(base: string | null, steps: RebaseStep[]): Promise<OperationResult> {
    if (base) assertCommit(base)
    if (!steps.length) throw failure('core.nothingToRewrite')
    const first = steps.find((s) => s.action !== 'drop')
    if (first && (first.action === 'squash' || first.action === 'fixup')) {
      throw failure('core.firstCannotSquash')
    }
    const dirPath = await this.output(['rev-parse', '--git-path', 'gittools-rebase'])
    const dir = resolve(this.root, dirPath.trim())
    await rm(dir, { recursive: true, force: true })
    await mkdir(dir, { recursive: true })

    const todo: string[] = []
    for (const [i, step] of steps.entries()) {
      assertCommit(step.sha)
      const amend = async () => {
        const file = join(dir, `msg-${i}.txt`)
        await writeFile(file, step.message!, 'utf8')
        todo.push(`exec git commit --amend --allow-empty -F ${shellQuote(file)}`)
      }
      if (step.action === 'reword') {
        todo.push(`pick ${step.sha}`)
        if (step.message?.trim()) await amend()
      } else {
        todo.push(`${step.action} ${step.sha}`)
        if (step.action === 'squash' && step.message?.trim()) await amend()
      }
    }
    const todoFile = join(dir, 'todo.txt')
    await writeFile(todoFile, todo.join('\n') + '\n', 'utf8')
    await this.assertReset('HEAD')
    await this.assertReplay(base, steps.map((s) => s.sha))
    return this.runOperation(['rebase', '-i', '--autostash', base ?? '--root'], () => t('core.historyRewritten'), {
      env: { GIT_SEQUENCE_EDITOR: `cp ${shellQuote(todoFile)}` }
    })
  }
}
