import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Backend, type BackendHost } from '../src/backend/backend'
import { onGitCommand, runGit } from '../src/core/exec'
import { GitRepository } from '../src/core/repository'
import { createRepo, linkOrSkip } from './helpers'

// Estes testes contam processos git: cada comando iniciado vira um aviso sem código de saída.

/** Comandos git iniciados enquanto `fn` roda (um processo por comando). */
async function countGit<T>(fn: () => Promise<T>): Promise<{ result: T; processes: string[][] }> {
  const started: string[][] = []
  const stop = onGitCommand((entry) => {
    if (entry.exitCode === undefined) started.push(entry.args)
  })
  try {
    return { result: await fn(), processes: started }
  } finally {
    stop()
  }
}

const dirs: string[] = []
const backends: Backend[] = []
afterEach(() => {
  backends.splice(0).forEach((b) => b.dispose())
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function fakeHost(): BackendHost {
  const data = mkdtempSync(join(tmpdir(), 'gittools-data-'))
  dirs.push(data)
  const host: BackendHost = {
    dataDir: () => data,
    homeDir: () => data,
    documentsDir: () => data,
    systemLocales: () => ['pt-BR'],
    versions: () => ({ host: 'vscode', version: '1.0.0', electron: '', chrome: '', node: process.versions.node, platform: 'test' }),
    emit: () => undefined,
    pickFolder: async () => null,
    openPath: async () => undefined,
    openInEditor: async () => undefined,
    testEditor: async () => undefined,
    detectEditors: () => [],
    chooseEditor: async () => null,
    openDiffWindow: () => undefined,
    settingsChanged: () => undefined
  }
  return host
}

function newBackend(): Backend {
  const backend = new Backend(fakeHost())
  backends.push(backend)
  return backend
}

describe('GitRepository: processos git', () => {
  it('open abre exatamente 1 processo git', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    const { result, processes } = await countGit(() => GitRepository.open(t.dir))
    expect(processes).toHaveLength(1)
    expect(result.root).toBe(t.repo.root)
  })

  it('status sem contagens abre 1 processo; com contagens, 3, e isso não cresce com os arquivos novos', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    for (let n = 0; n < 20; n++) t.write(`novo-${n}.txt`, 'x\n')
    const plain = await countGit(() => t.repo.status())
    expect(plain.processes).toHaveLength(1)
    const withStats = await countGit(() => t.repo.status(true))
    expect(withStats.processes).toHaveLength(3)
  })

  it('gitDir de instância criada direto descobre a pasta .git uma vez e guarda', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    const repo = new GitRepository(t.repo.root)
    const first = await countGit(() => repo.gitDir())
    expect(first.processes).toHaveLength(1)
    expect(basename(first.result)).toBe('.git')
    const second = await countGit(() => repo.gitDir())
    expect(second.processes).toHaveLength(0)
    expect(second.result).toBe(first.result)
  })

  it('a segunda chamada de operationState não abre processo e acompanha merge com conflito e aborto', async () => {
    const t = await createRepo()
    await t.commit('base', { 'a.txt': 'base\n' })
    await t.git('checkout', '-q', '-b', 'feature')
    await t.commit('feature', { 'a.txt': 'feature\n' })
    await t.git('checkout', '-q', 'main')
    await t.commit('main', { 'a.txt': 'main\n' })
    const repo = await GitRepository.open(t.dir)

    expect(await repo.operationState()).toEqual({ kind: 'none' })

    // Conflito: o git sai com código 1, que é esperado aqui.
    await runGit(t.dir, ['merge', 'feature'], { okExitCodes: [0, 1] })
    const during = await countGit(() => repo.operationState())
    expect(during.processes).toHaveLength(0)
    expect(during.result).toEqual({ kind: 'merge', head: expect.any(String) })

    await runGit(t.dir, ['merge', '--abort'])
    const after = await countGit(() => repo.operationState())
    expect(after.processes).toHaveLength(0)
    expect(after.result).toEqual({ kind: 'none' })
  })

  it('a segunda chamada de log abre exatamente 1 processo e devolve o mesmo resultado', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    await t.commit('segundo', { 'a.txt': 'b\n' })
    const repo = await GitRepository.open(t.dir)
    const first = await repo.log()
    expect(first.map((c) => c.subject)).toEqual(['segundo', 'primeiro'])

    const second = await countGit(() => repo.log())
    expect(second.processes).toHaveLength(1)
    expect(second.result).toEqual(first)
  })

  it('repositório sem commits: log e log({ all: true }) devolvem []', async () => {
    const t = await createRepo()
    expect(await t.repo.log()).toEqual([])
    expect(await t.repo.log({ all: true })).toEqual([])
    // Segunda rodada, já sem a lembrança do HEAD: a resposta não muda.
    expect(await t.repo.log()).toEqual([])
    expect(await t.repo.log({ all: true })).toEqual([])
  })

  it('branch órfã depois de commits: log devolve [] e log({ all: true }) devolve os commits das outras branches', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    await t.commit('segundo', { 'a.txt': 'b\n' })
    await t.git('checkout', '-q', '--orphan', 'novo')

    const fresh = await GitRepository.open(t.dir)
    expect(await fresh.log()).toEqual([])
    expect((await fresh.log({ all: true })).map((c) => c.subject)).toEqual(['segundo', 'primeiro'])
  })

  it('HEAD que virou órfão depois de já ter sido visto: log cai no caminho completo e devolve []', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    await t.commit('segundo', { 'a.txt': 'b\n' })
    const repo = await GitRepository.open(t.dir)
    // Lembra que o HEAD existe.
    expect((await repo.log()).map((c) => c.subject)).toEqual(['segundo', 'primeiro'])

    await t.git('checkout', '-q', '--orphan', 'novo')
    expect(await repo.log()).toEqual([])
    expect((await repo.log({ all: true })).map((c) => c.subject)).toEqual(['segundo', 'primeiro'])
    // E de novo, agora sem a lembrança: continua correto.
    expect(await repo.log()).toEqual([])
  })

  it('HEAD destacado: log continua devolvendo os commits, inclusive com a lembrança', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    await t.commit('segundo', { 'a.txt': 'b\n' })
    const repo = await GitRepository.open(t.dir)
    await repo.log()
    await t.git('checkout', '-q', '--detach')
    expect((await repo.log()).map((c) => c.subject)).toEqual(['segundo', 'primeiro'])
  })
})

describe('Backend: processos git na abertura', () => {
  it('abrir um repositório roda um único rev-parse, sem rev-parse --git-dir', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    const backend = newBackend()
    const { processes } = await countGit(() => backend.invoke('app:openRepository', [t.dir]))
    const revParse = processes.filter((args) => args[0] === 'rev-parse')
    expect(revParse).toHaveLength(1)
    expect(revParse[0]).toContain('--show-toplevel')
    expect(revParse[0]).toContain('--absolute-git-dir')
    expect(processes.some((args) => args.includes('--git-dir'))).toBe(false)
  })

  it('chamadas repo:invoke com o root exato funcionam', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    const backend = newBackend()
    const info = (await backend.invoke('app:openRepository', [t.dir])) as { root: string }
    const status = (await backend.invoke('repo:invoke', ['status', [], info.root])) as { branch: string }
    expect(status.branch).toBe('main')
    const again = (await backend.invoke('repo:invoke', ['log', [{ all: true }], info.root])) as { subject: string }[]
    expect(again.map((c) => c.subject)).toEqual(['primeiro'])
  })

  it('o mesmo repositório por outro caminho (barra no fim) não é duplicado', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    const backend = newBackend()
    const first = await backend.setRepository(await GitRepository.open(t.dir))
    const again = await backend.setRepository(new GitRepository(t.dir + '/'))
    expect(again.root).toBe(first.root)
    expect((await backend.openRepositories()).repos).toHaveLength(1)
  })

  it('depois de fechar, o repositório pode ser aberto de novo', async () => {
    const t = await createRepo()
    await t.commit('primeiro', { 'a.txt': 'a\n' })
    const backend = newBackend()
    const first = await backend.setRepository(await GitRepository.open(t.dir))
    await backend.closeRepository(first.root)
    expect((await backend.openRepositories()).repos).toHaveLength(0)
    await backend.setRepository(await GitRepository.open(t.dir))
    expect((await backend.openRepositories()).repos).toHaveLength(1)
  })

  it('commitDetails abre exatamente 1 processo, no commit normal, no raiz e no merge', async () => {
    const t = await createRepo()
    const root = await t.commit('raiz', { 'a.txt': 'a\n' })
    await t.commit('segundo', { 'a.txt': 'b\n', 'b.txt': 'b\n' })
    await t.git('checkout', '-q', '-b', 'feat')
    await t.commit('feat', { 'f.txt': 'f\n' })
    await t.git('checkout', '-q', 'main')
    await t.commit('main', { 'm.txt': 'm\n' })
    await t.git('merge', '-q', '--no-edit', 'feat')
    const merge = (await t.git('rev-parse', 'HEAD')).trim()
    const repo = await GitRepository.open(t.dir)
    for (const sha of [root, merge, 'HEAD~1']) {
      const { result, processes } = await countGit(() => repo.commitDetails(sha))
      expect(processes).toHaveLength(1)
      expect(result.files.length).toBeGreaterThan(0)
    }
  })

  it('diff de commit normal abre 1 processo; no commit raiz, 3 (a tentativa com ^, a árvore vazia e a diff)', async () => {
    const t = await createRepo()
    const root = await t.commit('raiz', { 'a.txt': 'a\n' })
    const second = await t.commit('segundo', { 'a.txt': 'b\n' })
    const repo = await GitRepository.open(t.dir)
    const normal = await countGit(() => repo.diff({ kind: 'commit', sha: second }))
    expect(normal.processes).toHaveLength(1)
    expect(normal.result).toHaveLength(1)
    // Instância nova: a árvore vazia ainda não está guardada, então ela entra na conta.
    const fresh = await GitRepository.open(t.dir)
    const rootDiff = await countGit(() => fresh.diff({ kind: 'commit', sha: root }))
    expect(rootDiff.processes).toHaveLength(3)
    expect(rootDiff.result).toHaveLength(1)
  })
})

/**
 * Remoto bare "origin" com `main` e as remotas pedidas, todas um commit à frente de `main`. A local `x` começa
 * um commit atrás de `origin/x`, sem upstream; `novo` não tem local.
 */
async function withRemoteBranches() {
  const t = await createRepo()
  const bare = mkdtempSync(join(tmpdir(), 'gittools-proc-bare-'))
  dirs.push(bare)
  await runGit(bare, ['init', '-q', '--bare', '-b', 'main'])
  await t.commit('base', { 'a.txt': 'a\n' })
  await t.repo.addRemote('origin', bare)
  await t.git('branch', 'x')
  await t.git('checkout', '-q', '-b', 'frente')
  await t.commit('do remoto', { 'r.txt': 'r\n' })
  await t.git('push', '-q', 'origin', 'main', 'frente:x', 'frente:novo')
  await t.git('fetch', '-q', 'origin')
  await t.git('checkout', '-q', 'main')
  // Como no app, em que a leitura da tela já descobriu os caminhos da operação em andamento.
  await t.repo.operationState()
  return t
}

/** Commit só na local `x`, para divergir de `origin/x`. */
async function diverge(t: Awaited<ReturnType<typeof withRemoteBranches>>) {
  await t.git('checkout', '-q', 'x')
  await t.commit('local', { 'l.txt': 'l\n' })
  await t.git('checkout', '-q', 'main')
}

/** Subcomando de cada processo, sem as opções globais (`-c chave=valor`, `--literal-pathspecs`). */
const commands = (processes: string[][]) => processes.map((args) => args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c'))

/**
 * Processo a mais do avanço rápido quando a conferência de disco roda. Só no Windows, onde o git atravessa junção
 * como se fosse pasta; fora dele o avanço rápido não ganha processo.
 */
const FF_CHECK = process.platform === 'win32' ? ['diff'] : []

/** Processo a mais da conferência de junção antes de trocar de branch ou de um merge comum, também só no Windows. */
const SWITCH_CHECK = process.platform === 'win32' ? ['diff'] : []

/** Antes de quem faz `reset --hard` por dentro (autostash, `stash`): o que o HEAD tem e o índice não. Só no Windows. */
const HEAD_CHECK = process.platform === 'win32' ? ['diff'] : []

describe('GitRepository: processos git do checkout de branch remota', () => {
  it('checkout de local: 2; de remota sem local: 4 (no Windows, um diff a mais em cada)', async () => {
    const t = await withRemoteBranches()
    expect((await countGit(() => t.repo.checkout('x'))).processes).toHaveLength(2 + SWITCH_CHECK.length)
    expect((await countGit(() => t.repo.checkout('origin/novo'))).processes).toHaveLength(4 + SWITCH_CHECK.length)
  })

  it('remoto com barra no nome: refs() e branches() seguem em 1 processo; de remota sem local, 4 (#295)', async () => {
    const t = await withRemoteBranches()
    await t.git('remote', 'rename', 'origin', 'my/remote')
    const refs = await countGit(() => t.repo.refs())
    expect(refs.processes).toHaveLength(1)
    expect(refs.result.branches.find((b) => b.name === 'my/remote/novo')?.remote).toBe('my/remote')
    expect((await countGit(() => t.repo.branches())).processes).toHaveLength(1)
    expect((await countGit(() => t.repo.checkout('my/remote/novo'))).processes).toHaveLength(4 + SWITCH_CHECK.length)
  })

  it('contar o que falta (local sem o upstream clicado): 1; "Só trocar" custa o mesmo que o checkout de local', async () => {
    const t = await withRemoteBranches()
    const counted = await countGit(() => t.repo.aheadBehind('refs/heads/x', 'refs/remotes/origin/x'))
    expect(commands(counted.processes)).toEqual(['rev-list'])
    expect((await countGit(() => t.repo.checkout('x'))).processes).toHaveLength(2 + SWITCH_CHECK.length)
  })

  it('merge comum: 1 processo; no Windows, dois diffs antes', async () => {
    const t = await withRemoteBranches()
    const { result, processes } = await countGit(() => t.repo.merge('origin/x'))
    expect(result.ok).toBe(true)
    expect(commands(processes)).toEqual([...HEAD_CHECK, ...SWITCH_CHECK, 'merge'])
  })

  it('merge em outra branch: status, checkout e merge; no Windows, um diff antes da troca e dois antes do merge', async () => {
    const t = await withRemoteBranches()
    const { result, processes } = await countGit(() => t.repo.merge('origin/x', 'x'))
    expect(result.ok).toBe(true)
    expect(commands(processes)).toEqual(['status', ...SWITCH_CHECK, 'checkout', ...HEAD_CHECK, ...SWITCH_CHECK, 'merge'])
  })

  it('junção no caminho de um arquivo novo: no Windows a troca para no ls-files, sem checkout', async (ctx) => {
    const t = await createRepo()
    await t.commit('base', { 'a.txt': 'a\n' })
    await t.git('checkout', '-q', '-b', 'x')
    await t.commit('na x', { 'cache/item.txt': 'da x\n' })
    await t.git('checkout', '-q', 'main')
    writeFileSync(join(t.dir, '.git', 'info', 'exclude'), 'cache\n')
    const outside = mkdtempSync(join(tmpdir(), 'gittools-link-'))
    dirs.push(outside)
    linkOrSkip(ctx, outside, join(t.dir, 'cache'), 'junction')
    const windows = process.platform === 'win32'

    const { processes } = await countGit(async () => {
      const run = t.repo.checkout('x')
      // Fora do Windows o git troca o link por uma pasta de verdade.
      if (windows) await expect(run).rejects.toThrow('cache')
      else await run
    })

    expect(commands(processes)).toEqual(windows ? ['show-ref', 'diff', 'ls-files'] : ['show-ref', 'checkout'])
  })

  it.each([
    { on: 'main', mode: 'ff' as const, expected: ['symbolic-ref', 'fetch', ...SWITCH_CHECK, 'checkout', ...FF_CHECK, 'merge'] },
    { on: 'x', mode: 'ff' as const, expected: ['symbolic-ref', 'fetch', ...FF_CHECK, 'merge'] },
    { on: 'main', mode: 'merge' as const, expected: ['symbolic-ref', 'fetch', ...SWITCH_CHECK, 'checkout', 'diff', 'merge'] },
    { on: 'x', mode: 'merge' as const, expected: ['symbolic-ref', 'fetch', 'diff', 'merge'] }
  ])('atualizar ($mode) estando em $on', async ({ on, mode, expected }) => {
    const t = await withRemoteBranches()
    if (mode === 'merge') await diverge(t)
    await t.git('checkout', '-q', on)
    const { result, processes } = await countGit(() => t.repo.checkoutAndUpdate('origin/x', mode))
    expect(result.ok).toBe(true)
    expect(commands(processes)).toEqual(expected)
  })

  it('suspeito no disco que é rastreado soma só o ls-files', async () => {
    const t = await withRemoteBranches()
    // O remoto troca o arquivo "a.txt", rastreado aqui, por uma pasta.
    await t.git('checkout', '-q', '-b', 'vira-pasta', 'origin/x')
    await t.git('rm', '-q', 'a.txt')
    await t.commit('a vira pasta', { 'a.txt/dentro.txt': 'd\n' })
    await t.git('push', '-q', 'origin', 'vira-pasta:x')
    await diverge(t)
    await t.git('checkout', '-q', 'x')
    const { result, processes } = await countGit(() => t.repo.checkoutAndUpdate('origin/x', 'merge'))
    expect(result.ok).toBe(true)
    expect(commands(processes)).toEqual(['symbolic-ref', 'fetch', 'diff', 'ls-files', 'merge'])
  })

  it('link rastreado que o remoto troca por pasta: o link é conferido no índice, com um ls-files a mais', async (ctx) => {
    const t = await withRemoteBranches()
    const outside = mkdtempSync(join(tmpdir(), 'gittools-link-'))
    dirs.push(outside)
    await t.git('config', 'core.symlinks', 'true')
    // Um commit com o link em `x` e, a partir dele, o remoto troca o link por uma pasta.
    await t.git('checkout', '-q', '-b', 'com-link', 'origin/x')
    linkOrSkip(ctx, outside, join(t.dir, 'atalho'), 'dir')
    await t.commit('link', {})
    await t.git('push', '-q', 'origin', 'com-link:x')
    await t.git('checkout', '-q', '-B', 'x', 'origin/x')
    await t.git('checkout', '-q', '-b', 'vira-pasta', 'origin/x')
    await t.git('rm', '-q', 'atalho')
    await t.commit('atalho vira pasta', { 'atalho/dentro.txt': 'd\n' })
    await t.git('push', '-q', 'origin', 'vira-pasta:x')
    // A local diverge, para que o caminho seja o do merge.
    await t.git('checkout', '-q', 'x')
    await t.commit('local', { 'l.txt': 'l\n' })

    const { result, processes } = await countGit(() => t.repo.checkoutAndUpdate('origin/x', 'merge'))
    expect(result.ok).toBe(true)
    expect(commands(processes)).toEqual(['symbolic-ref', 'fetch', 'diff', 'ls-files', 'ls-files', 'merge'])
  })

  it('HEAD destacado soma 1 (e a conferência no Windows)', async () => {
    const t = await withRemoteBranches()
    await t.git('checkout', '-q', '--detach')
    const { processes } = await countGit(() => t.repo.checkoutAndUpdate('origin/x', 'ff'))
    expect(commands(processes)).toEqual(['symbolic-ref', 'rev-parse', 'fetch', ...SWITCH_CHECK, 'checkout', ...FF_CHECK, 'merge'])
  })

  it.each([
    // Recusado pela conferência de disco: o merge nem roda. O suspeito custa o `ls-files` e o segundo `diff`.
    {
      why: 'arquivo no disco',
      mode: 'merge' as const,
      expected: ['symbolic-ref', 'fetch', ...SWITCH_CHECK, 'checkout', 'diff', 'ls-files', 'diff', 'checkout']
    },
    // No Windows o avanço rápido passa pela mesma conferência, então recusa antes do `merge`.
    {
      why: 'arquivo no disco no avanço rápido (Windows) ou recusa do git',
      mode: 'ff' as const,
      expected:
        process.platform === 'win32'
          ? ['symbolic-ref', 'fetch', 'diff', 'checkout', 'diff', 'ls-files', 'diff', 'checkout']
          : ['symbolic-ref', 'fetch', 'checkout', 'merge', 'checkout']
    }
  ])('recusa com volta soma só a volta, sem status: $why', async ({ mode, expected }) => {
    const t = await withRemoteBranches()
    if (mode === 'merge') await diverge(t)
    t.write('r.txt', 'meu\n')
    const { processes } = await countGit(() => expect(t.repo.checkoutAndUpdate('origin/x', mode)).rejects.toThrow('r.txt'))
    expect(commands(processes)).toEqual(expected)
  })
})

/** Processo a mais de quem repete ou desfaz commits: um `log` com o que eles tocam. Só no Windows. */
const LOG_CHECK = process.platform === 'win32' ? ['log'] : []
/** Processo a mais de quem grava um caminho de um commit: o `ls-tree` do que há nele. Só no Windows. */
const TREE_CHECK = process.platform === 'win32' ? ['ls-tree'] : []

describe('GitRepository: processos git das operações que gravam na pasta de trabalho', () => {
  type Repo = Awaited<ReturnType<typeof withRemoteBranches>>
  const shaOf = async (t: Repo, rev: string) => (await t.git('rev-parse', rev)).trim()

  /** Cherry-pick parado no primeiro commit, que conflita; o segundo só cria um arquivo. O estado já foi lido uma vez. */
  async function stoppedPicks(t: Repo, count = 2) {
    await t.git('checkout', '-q', '-b', 'picks')
    await t.commit('conflita', { 'a.txt': 'da picks\n' })
    await t.commit('cria', { 'p.txt': 'p\n' })
    await t.git('checkout', '-q', 'main')
    await t.commit('mexe', { 'a.txt': 'da main\n' })
    const shas = [await shaOf(t, 'picks~1'), await shaOf(t, 'picks')]
    await t.repo.cherryPickCommits('main', shas.slice(0, count))
    expect((await t.repo.operationState()).kind).toBe('cherry-pick')
  }

  const cases: { name: string; run: (t: Repo) => Promise<() => Promise<unknown>>; expected: (string | undefined)[] }[] = [
    {
      name: 'createBranch com checkout a partir de um ponto',
      run: async (t) => () => t.repo.createBranch('nova', 'origin/x', true),
      expected: [...(process.platform === 'win32' ? ['show-ref', 'diff'] : []), 'checkout']
    },
    {
      name: 'createBranch com checkout sem ponto de partida',
      run: async (t) => () => t.repo.createBranch('nova', undefined, true),
      expected: ['checkout']
    },
    {
      name: 'reset hard',
      run: async (t) => {
        const sha = await shaOf(t, 'origin/x')
        return () => t.repo.resetTo(sha, 'hard')
      },
      expected: [...SWITCH_CHECK, 'reset']
    },
    {
      name: 'reset soft não confere nada',
      run: async (t) => {
        const sha = await shaOf(t, 'origin/x')
        return () => t.repo.resetTo(sha, 'soft')
      },
      expected: ['reset']
    },
    {
      name: 'cherry-pick',
      run: async (t) => {
        const sha = await shaOf(t, 'origin/x')
        return () => t.repo.cherryPickCommits('main', [sha])
      },
      expected: ['rev-list', 'status', ...LOG_CHECK, 'cherry-pick']
    },
    {
      name: 'trazer o arquivo de um commit (versão)',
      run: async (t) => {
        const sha = await shaOf(t, 'origin/x')
        return () => t.repo.cherryPickFiles('main', [sha], ['r.txt'], 'version')
      },
      // O `undefined` é o `git --version`, que diz se o git aceita a lista de caminhos pela entrada padrão.
      expected: ['rev-list', 'status', 'cat-file', ...TREE_CHECK, undefined, 'checkout']
    },
    {
      name: 'restaurar um arquivo',
      run: async (t) => {
        const sha = await shaOf(t, 'origin/x')
        return () => t.repo.restoreFile(sha, 'r.txt')
      },
      expected: [...TREE_CHECK, 'checkout']
    },
    {
      name: 'revert',
      run: async (t) => {
        await t.commit('outro', { 'o.txt': 'o\n' })
        const sha = await shaOf(t, 'HEAD')
        return () => t.repo.revertCommit(sha)
      },
      expected: ['rev-list', ...LOG_CHECK, 'revert']
    },
    {
      name: 'rebase',
      run: async (t) => () => t.repo.rebase('x', 'origin/x'),
      expected: [...HEAD_CHECK, ...SWITCH_CHECK, ...LOG_CHECK, ...SWITCH_CHECK, 'rebase']
    },
    {
      name: 'rebase interativo',
      run: async (t) => {
        await t.commit('outro', { 'o.txt': 'o\n' })
        const base = await shaOf(t, 'HEAD~1')
        const sha = await shaOf(t, 'HEAD')
        return () => t.repo.interactiveRebase(base, [{ sha, action: 'pick' }])
      },
      expected: ['rev-parse', ...HEAD_CHECK, ...SWITCH_CHECK, ...LOG_CHECK, 'rebase']
    },
    {
      name: 'stash apply com arquivo não rastreado',
      run: async (t) => {
        t.write('novo.txt', 'n\n')
        await t.git('stash', 'push', '-q', '-u')
        return () => t.repo.stashApply(0)
      },
      expected: [...LOG_CHECK, 'stash']
    },
    {
      name: 'stash pop sem arquivo não rastreado',
      run: async (t) => {
        t.write('a.txt', 'mudado\n')
        await t.git('stash', 'push', '-q')
        return () => t.repo.stashApply(0, true)
      },
      expected: [...LOG_CHECK, 'stash']
    },
    {
      name: 'stash',
      run: async (t) => {
        t.write('a.txt', 'mudado\n')
        return () => t.repo.stash()
      },
      expected: [...HEAD_CHECK, 'stash']
    },
    {
      name: 'abortar um cherry-pick parado',
      run: async (t) => {
        await stoppedPicks(t)
        return () => t.repo.abortOperation()
      },
      expected: [...HEAD_CHECK, 'cherry-pick']
    },
    {
      name: 'continuar a sequência de cherry-pick',
      run: async (t) => {
        await stoppedPicks(t)
        t.write('a.txt', 'resolvido\n')
        await t.git('add', 'a.txt')
        return () => t.repo.continueOperation()
      },
      expected: ['status', ...LOG_CHECK, 'cherry-pick']
    },
    {
      name: 'pular na sequência de cherry-pick',
      run: async (t) => {
        await stoppedPicks(t)
        return () => t.repo.skipOperation()
      },
      expected: [...HEAD_CHECK, ...LOG_CHECK, 'cherry-pick']
    },
    {
      // Nada falta repetir: sem revisões não há `log`, que sem elas leria o histórico inteiro.
      name: 'concluir um cherry-pick de um commit só',
      run: async (t) => {
        await stoppedPicks(t, 1)
        t.write('a.txt', 'resolvido\n')
        await t.git('add', 'a.txt')
        return () => t.repo.continueOperation()
      },
      expected: ['status', 'cherry-pick']
    },
    {
      name: 'pull',
      run: async (t) => {
        await t.git('checkout', '-q', 'x')
        await t.git('branch', '-q', '-u', 'origin/x')
        return () => t.repo.pull()
      },
      // No Windows: o `fetch`, o que o HEAD tem e o índice não, o que o destino tem de novo e o que os commits locais tocam.
      expected: [...(process.platform === 'win32' ? ['fetch', 'diff', 'diff', 'log'] : []), 'pull']
    }
  ]

  it.each(cases)('$name', async ({ run, expected }) => {
    const t = await withRemoteBranches()
    const operation = await run(t)
    const { processes } = await countGit(operation)
    expect(commands(processes)).toEqual(expected)
    // O `runGit` só tira da fila o comando de rede que começa pelo subcomando: com uma opção antes dele, um `pull` lento
    // ocuparia uma vaga e travaria as leituras da tela.
    for (const args of processes) if (args.includes('pull')) expect(args[0]).toBe('pull')
    // Sem o `--no-all`, o `fetch.all` mudaria o que o `FETCH_HEAD` aponta.
    for (const args of processes) if (args[0] === 'fetch') expect(args).toEqual(['fetch', '--no-all'])
  })
})
