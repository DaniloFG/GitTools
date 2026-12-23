// Ajudantes dos testes que trocam uma pasta por junção (ou link) para fora do repositório: o remoto de teste, a
// montagem da junção e a conferência da recusa no Windows.
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, type TestContext } from 'vitest'
import { runGit } from '../../src/core/exec'
import { createRepo, linkOrSkip, lines } from '../helpers'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gittools-checkout-'))
  dirs.push(dir)
  return dir
}

/** Arquivos da pasta de trabalho (inclusive ignorados e não rastreados) com o conteúdo. */
export function workingFiles(dir: string, prefix = ''): Record<string, string> {
  const found: Record<string, string> = {}
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.name === '.git') continue
    if (entry.isDirectory()) Object.assign(found, workingFiles(dir, path))
    else found[path] = readFileSync(join(dir, path), 'utf8')
  }
  return found
}

/**
 * Repositório com um remoto bare "origin" que tem `main` e `x`, ambas com local acompanhando, e um clone "servidor"
 * que publica commits que o repositório só conhece depois de um fetch.
 */
export async function withRemote(branch = 'x') {
  const t = await createRepo()
  const bare = tempDir()
  await runGit(bare, ['init', '-q', '--bare', '-b', 'main'])
  await t.commit('base', { 'a.txt': 'a\n', 'b.txt': lines('um', 'dois', 'três') })
  await t.repo.addRemote('origin', bare)
  await t.git('branch', branch)
  await t.git('push', '-q', '-u', 'origin', 'main', branch)

  const server = tempDir()
  const serverGit = async (...args: string[]) => (await runGit(server, args)).stdout.trim()
  // O `-c` do clone grava `core.autocrlf=false` antes do checkout: no Windows, um clone sem ele sai com CRLF e o
  // commit do servidor alteraria o a.txt sem querer.
  await serverGit('clone', '-q', '-c', 'core.autocrlf=false', bare, '.')
  await serverGit('config', 'user.name', 'Server')
  await serverGit('config', 'user.email', 'server@example.com')
  await serverGit('config', 'commit.gpgsign', 'false')
  const publish = async (files: Record<string, string>, remove: string[] = [], target = branch) => {
    await serverGit('checkout', '-q', target)
    for (const path of remove) rmSync(join(server, path), { recursive: true })
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(server, path)), { recursive: true })
      writeFileSync(join(server, path), content)
    }
    await serverGit('add', '-A', '-f')
    await serverGit('commit', '-q', '-m', 'servidor')
    await serverGit('push', '-q', 'origin', target)
    return serverGit('rev-parse', 'HEAD')
  }

  const rev = async (ref: string) => (await t.git('rev-parse', ref)).trim()
  const current = async () => (await t.git('branch', '--show-current')).trim()
  /** Commit só na local `branch`, sem sair de onde está. */
  const commitLocal = async (files: Record<string, string>) => {
    const before = await current()
    await t.git('checkout', '-q', branch)
    const sha = await t.commit('local', files)
    await t.git('checkout', '-q', before)
    return sha
  }
  const exclude = (pattern: string) => writeFileSync(join(t.dir, '.git', 'info', 'exclude'), `${pattern}\n`)
  /** Tudo o que uma recusa não pode mudar. */
  const snapshot = async () => ({
    head: (await runGit(t.dir, ['symbolic-ref', '-q', 'HEAD'], { okExitCodes: [0, 1] })).stdout.trim(),
    sha: await rev('HEAD'),
    locals: await t.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
    status: await t.git('status', '--porcelain'),
    stash: await t.git('stash', 'list'),
    files: workingFiles(t.dir)
  })
  return { ...t, bare, server, serverGit, publish, rev, current, commitLocal, exclude, snapshot }
}

export type Remote = Awaited<ReturnType<typeof withRemote>>

/** Mensagem do erro de uma chamada que tem de falhar. */
export async function messageOf(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => null,
    (e: unknown) => e
  )
  expect(error).toBeInstanceOf(Error)
  return (error as Error).message
}

/**
 * Na `main`, uma junção ignorada em `link` leva a uma pasta de fora, e a `x` local (ou o que `arrange` montar) tem um
 * arquivo dentro desse caminho. Para o git do Windows a junção é pasta comum: ele gravaria o arquivo novo através
 * dela, fora do repositório.
 */
export async function withJunction(
  ctx: TestContext,
  {
    content,
    link = 'cache',
    arrange = (t: Remote) => t.commitLocal({ [`${link}/item.txt`]: 'da x\n' })
  }: { content?: string; link?: string; arrange?: (t: Remote) => Promise<unknown> } = {}
) {
  const t = await withRemote()
  await arrange(t)
  t.exclude('cache')
  const outside = tempDir()
  if (content !== undefined) writeFileSync(join(outside, 'item.txt'), content)
  linkOrSkip(ctx, outside, join(t.dir, link), 'junction')
  return { t, outside }
}

/**
 * No Windows a operação tem de ser recusada sem mexer em nada. Fora dele o git troca o link por uma pasta de verdade
 * ou recusa, e tanto faz. Em toda plataforma nada muda do lado de fora: essa conferência vem primeiro, para que a
 * falha mostre a gravação fora do repositório, e não só a mensagem que faltou.
 */
export async function expectRefusedOnWindows(run: () => Promise<unknown>, t: Remote, outside: string, link = 'cache') {
  // Numa branch sem commit não há sha: com `-q --verify` a leitura sai vazia em vez de falhar.
  const head = async () => ({
    branch: await t.current(),
    sha: (await runGit(t.dir, ['rev-parse', '-q', '--verify', 'HEAD'], { okExitCodes: [0, 1] })).stdout.trim()
  })
  const before = await head()
  const outsideBefore = workingFiles(outside)

  const running = run()
  await running.catch(() => undefined)

  expect(workingFiles(outside)).toEqual(outsideBefore)
  if (process.platform !== 'win32') return
  const [message, ...listed] = (await messageOf(running)).split('\n')
  expect(message).toContain('seriam sobrescritos')
  expect(listed).toEqual([link])
  expect(await head()).toEqual(before)
  expect(lstatSync(join(t.dir, link)).isSymbolicLink()).toBe(true)
}
