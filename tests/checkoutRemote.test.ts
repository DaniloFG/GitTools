import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, type TestContext } from 'vitest'
import { onGitCommand, runGit } from '../src/core/exec'
import { createRepo, linkOrSkip, lines } from './helpers'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gittools-checkout-'))
  dirs.push(dir)
  return dir
}

/** Arquivos da pasta de trabalho (inclusive ignorados e não rastreados) com o conteúdo. */
function workingFiles(dir: string, prefix = ''): Record<string, string> {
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
async function withRemote(branch = 'x') {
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

/** Mensagem do erro de uma chamada que tem de falhar. */
async function messageOf(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => null,
    (e: unknown) => e
  )
  expect(error).toBeInstanceOf(Error)
  return (error as Error).message
}

const MODES = ['ff', 'merge'] as const

/**
 * `d/um.txt` rastreado e a pasta `d` trocada por uma junção para `outside`, que já tem o mesmo um.txt; em seguida
 * o remoto acrescenta `d/dois.txt`. Devolve o repositório pronto para atualizar e a pasta de destino da junção.
 */
async function folderSwappedForLink(ctx: TestContext, mode: (typeof MODES)[number]) {
  const t = await withRemote()
  await t.publish({ 'd/um.txt': '1\n' })
  await t.repo.checkoutAndUpdate('origin/x', 'ff')
  if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
  const outside = tempDir()
  writeFileSync(join(outside, 'um.txt'), '1\n')
  rmSync(join(t.dir, 'd'), { recursive: true })
  linkOrSkip(ctx, outside, join(t.dir, 'd'), 'junction')
  await t.publish({ 'd/dois.txt': '2\n' })
  return { t, outside }
}

/**
 * Histórico cruzado: a `main` (sem cache/item.txt) e a `x` (com) têm duas bases, b1 (mantém o arquivo) e b2 (removeu).
 * As datas fixam qual delas o `git diff main...x` escolhe: nas duas ordens, uma delas é a b1, em que a `x` parece não
 * ter mexido no arquivo, embora o merge o crie.
 */
async function crissCross(t: Awaited<ReturnType<typeof withRemote>>, newer: 'b1' | 'b2') {
  const commitOn = async (day: number, message: string) => {
    const date = `2026-01-0${day}T00:00:00Z`
    await runGit(t.dir, ['commit', '-q', '-m', message], { env: { GIT_COMMITTER_DATE: date } })
  }
  await t.commit('cache', { 'cache/item.txt': 'da base\n' })
  await t.git('checkout', '-q', '-b', 'b1')
  t.write('um.txt', '1\n')
  await t.git('add', '-A')
  await commitOn(newer === 'b1' ? 3 : 2, 'b1 mantém')
  await t.git('checkout', '-q', '-b', 'b2', 'main')
  await t.git('rm', '-q', '-r', 'cache')
  await commitOn(newer === 'b2' ? 3 : 2, 'b2 remove')
  await t.git('checkout', '-q', '-B', 'main', 'b2')
  await t.git('merge', '-q', '--no-edit', 'b1')
  await t.git('checkout', '-q', '-B', 'x', 'b1')
  await t.git('merge', '-q', '--no-commit', '--no-ff', 'b2')
  await t.git('checkout', 'b1', '--', 'cache')
  await t.git('commit', '-q', '-m', 'x fica com o arquivo')
  await t.git('checkout', '-q', 'main')
  expect((await t.git('merge-base', '--all', 'main', 'x')).trim().split('\n')).toHaveLength(2)
  expect(await t.git('ls-tree', '-r', '--name-only', 'main')).not.toContain('cache')
}

describe('aheadBehind', () => {
  it('conta os commits de cada lado, mesmo com uma tag de mesmo nome', async () => {
    const t = await withRemote()
    await t.commitLocal({ 'local.txt': '1\n' })
    await t.publish({ 'um.txt': '1\n' })
    await t.publish({ 'dois.txt': '2\n' })
    await t.git('fetch', '-q', 'origin')
    await t.git('tag', 'x', 'main')
    expect(await t.repo.aheadBehind('refs/heads/x', 'refs/remotes/origin/x')).toEqual({ ahead: 1, behind: 2 })
    expect(await t.repo.aheadBehind('refs/remotes/origin/x', 'refs/heads/x')).toEqual({ ahead: 2, behind: 1 })
    expect(await t.repo.aheadBehind('refs/heads/main', 'refs/remotes/origin/main')).toEqual({ ahead: 0, behind: 0 })
  })

  it('recusa ref que pareça opção', async () => {
    const t = await withRemote()
    await expect(t.repo.aheadBehind('--all', 'main')).rejects.toThrow()
    await expect(t.repo.aheadBehind('main', '-n')).rejects.toThrow()
  })
})

describe('checkoutAndUpdate', () => {
  it('avanço rápido traz até o commit ainda não buscado, sem commit de merge', async () => {
    const t = await withRemote()
    await t.publish({ 'um.txt': '1\n' })
    await t.git('fetch', '-q', 'origin')
    const tip = await t.publish({ 'dois.txt': '2\n' })

    const result = await t.repo.checkoutAndUpdate('origin/x', 'ff')

    expect(result).toEqual({ ok: true, message: 'Pull concluído.', conflicts: [] })
    expect(await t.current()).toBe('x')
    expect(await t.rev('x')).toBe(tip)
    expect(await t.rev('origin/x')).toBe(tip)
    expect((await t.git('rev-list', '--merges', 'x')).trim()).toBe('')
  })

  it('já na branch: atualiza sem checkout', async () => {
    const t = await withRemote()
    await t.git('checkout', '-q', 'x')
    const tip = await t.publish({ 'um.txt': '1\n' })
    await t.repo.checkoutAndUpdate('origin/x', 'ff')
    expect(await t.rev('x')).toBe(tip)
  })

  it('divergente sem conflito: merge com os dois pais', async () => {
    const t = await withRemote()
    const mine = await t.commitLocal({ 'local.txt': 'l\n' })
    const theirs = await t.publish({ 'remoto.txt': 'r\n' })

    const result = await t.repo.checkoutAndUpdate('origin/x', 'merge')

    expect(result).toEqual({ ok: true, message: 'Merge de origin/x concluído.', conflicts: [] })
    expect((await t.git('rev-list', '--parents', '-n1', 'x')).trim().split(' ').slice(1)).toEqual([mine, theirs])
  })

  it('divergente com conflito de conteúdo: fica na branch, com os conflitos para resolver', async () => {
    const t = await withRemote()
    await t.commitLocal({ 'a.txt': 'local\n' })
    await t.publish({ 'a.txt': 'remoto\n' })

    const result = await t.repo.checkoutAndUpdate('origin/x', 'merge')

    expect(result.ok).toBe(false)
    expect(result.conflicts).toEqual(['a.txt'])
    expect(await t.current()).toBe('x')
    expect((await t.repo.operationState()).kind).toBe('merge')
  })

  it.each(MODES)('suja sem conflito (%s): as alterações seguem', async (mode) => {
    const t = await withRemote()
    if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
    await t.publish({ 'um.txt': '1\n' })
    t.write('a.txt', 'alterado\n')
    t.write('novo.txt', 'novo\n')

    expect((await t.repo.checkoutAndUpdate('origin/x', mode)).ok).toBe(true)

    expect(await t.current()).toBe('x')
    expect(workingFiles(t.dir)).toMatchObject({ 'a.txt': 'alterado\n', 'novo.txt': 'novo\n', 'um.txt': '1\n' })
    expect(await t.git('stash', 'list')).toBe('')
  })

  it('suja em conflito na troca: aviso com o arquivo, em "Só trocar" e em "Atualizar"', async () => {
    const t = await withRemote()
    await t.commitLocal({ 'a.txt': 'da x\n' })
    await t.publish({ 'um.txt': '1\n' })
    t.write('a.txt', 'sem commit\n')
    const before = await t.snapshot()

    for (const run of [() => t.repo.checkout('x'), () => t.repo.checkoutAndUpdate('origin/x', 'merge')]) {
      const message = await messageOf(run())
      expect(message).toBe('Estes arquivos seriam sobrescritos. Faça commit, stash ou mova-os antes:\na.txt')
      expect(await t.snapshot()).toEqual(before)
    }
  })

  for (const mode of MODES) {
    for (const detached of [false, true]) {
      it(`recusa só na atualização (${mode}, HEAD ${detached ? 'destacado' : 'numa branch'}): volta para onde estava`, async () => {
        const t = await withRemote()
        if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
        await t.publish({ 'a.txt': 'do remoto\n' })
        if (detached) await t.git('checkout', '-q', '--detach')
        t.write('a.txt', 'sem commit\n')
        const before = await t.snapshot()
        expect(before.head).toBe(detached ? '' : 'refs/heads/main')

        const message = await messageOf(t.repo.checkoutAndUpdate('origin/x', mode))

        expect(message).toContain('a.txt')
        expect(message).toContain('seriam sobrescritos')
        expect(await t.snapshot()).toEqual(before)
      })
    }

    it(`arquivo não rastreado que o remoto traz não é sobrescrito (${mode})`, async () => {
      const t = await withRemote()
      if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
      await t.publish({ 'pasta/novo.txt': 'do remoto\n' })
      t.write('pasta/novo.txt', 'meu\n')
      const before = await t.snapshot()

      expect(await messageOf(t.repo.checkoutAndUpdate('origin/x', mode))).toContain('pasta/novo.txt')
      expect(await t.snapshot()).toEqual(before)
    })

    it(`arquivo ignorado que o remoto traz não é sobrescrito (${mode})`, async () => {
      const t = await withRemote()
      if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
      await t.publish({ 'segredo.env': 'do remoto\n' })
      t.exclude('segredo.env')
      t.write('segredo.env', 'meu\n')
      const before = await t.snapshot()

      expect(await messageOf(t.repo.checkoutAndUpdate('origin/x', mode))).toContain('segredo.env')
      expect(await t.snapshot()).toEqual(before)
    })

    it(`arquivo ignorado no lugar de uma pasta nova do remoto não se perde (${mode})`, async () => {
      const t = await withRemote()
      if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
      await t.publish({ 'cache/item.txt': 'do remoto\n' })
      t.exclude('cache')
      t.write('cache', 'meu\n')
      const before = await t.snapshot()

      await expect(t.repo.checkoutAndUpdate('origin/x', mode)).rejects.toThrow()
      expect(await t.snapshot()).toEqual(before)
    })

    it(`link ignorado no lugar de uma pasta nova do remoto não se perde (${mode})`, async (ctx) => {
      const t = await withRemote()
      if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
      await t.publish({ 'cache/sub/item.txt': 'do remoto\n' })
      const outside = tempDir()
      t.exclude('cache')
      linkOrSkip(ctx, outside, join(t.dir, 'cache'), 'junction')

      await expect(t.repo.checkoutAndUpdate('origin/x', mode)).rejects.toThrow()

      expect(lstatSync(join(t.dir, 'cache')).isSymbolicLink()).toBe(true)
      expect(readdirSync(outside)).toEqual([])
      expect(await t.current()).toBe('main')
    })

    it(`arquivo rastreado que o remoto trocou por pasta atualiza normalmente (${mode})`, async () => {
      const t = await withRemote()
      if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
      await t.publish({ 'a.txt/dentro.txt': 'pasta\n' }, ['a.txt'])

      expect((await t.repo.checkoutAndUpdate('origin/x', mode)).ok).toBe(true)
      expect(workingFiles(t.dir)['a.txt/dentro.txt']).toBe('pasta\n')
    })

    it(`junção ignorada com conteúdo que colide com o do remoto não é sobrescrita (${mode})`, async (ctx) => {
      const t = await withRemote()
      if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
      await t.publish({ 'cache/item.txt': 'do remoto\n' })
      const outside = tempDir()
      writeFileSync(join(outside, 'item.txt'), 'meu\n')
      t.exclude('cache')
      linkOrSkip(ctx, outside, join(t.dir, 'cache'), 'junction')

      await expect(t.repo.checkoutAndUpdate('origin/x', mode)).rejects.toThrow()

      expect(readFileSync(join(outside, 'item.txt'), 'utf8')).toBe('meu\n')
    })

    it(`link no lugar de uma pasta rastreada não recebe o arquivo novo do remoto (${mode})`, async (ctx) => {
      const { t, outside } = await folderSwappedForLink(ctx, mode)

      if (process.platform === 'win32') {
        // No Windows o git atravessa a junção como pasta comum, e a pasta rastreada já tem o mesmo conteúdo: a conferência
        // a aceita por escolha (ver `looseLinks`), e o arquivo novo cai no destino da junção.
        expect((await t.repo.checkoutAndUpdate('origin/x', mode)).ok).toBe(true)
        expect(readFileSync(join(outside, 'dois.txt'), 'utf8')).toBe('2\n')
      } else {
        await expect(t.repo.checkoutAndUpdate('origin/x', mode)).rejects.toThrow()
        expect(lstatSync(join(t.dir, 'd')).isSymbolicLink()).toBe(true)
        expect(readdirSync(outside)).toEqual(['um.txt'])
      }
    })

    it(`ignorado dentro da junção de uma pasta rastreada não trava a atualização (${mode})`, async (ctx) => {
      const { t, outside } = await folderSwappedForLink(ctx, mode)
      t.exclude('*.log')
      writeFileSync(join(outside, 'build.log'), 'meu\n')

      if (process.platform === 'win32') {
        // Pasta comum para o git do Windows: o ignorado de dentro não é arquivo que o remoto sobrescreveria.
        expect((await t.repo.checkoutAndUpdate('origin/x', mode)).ok).toBe(true)
        expect(readFileSync(join(outside, 'dois.txt'), 'utf8')).toBe('2\n')
        expect(readFileSync(join(outside, 'build.log'), 'utf8')).toBe('meu\n')
      } else {
        await expect(t.repo.checkoutAndUpdate('origin/x', mode)).rejects.toThrow()
        expect(lstatSync(join(t.dir, 'd')).isSymbolicLink()).toBe(true)
        expect(readFileSync(join(outside, 'build.log'), 'utf8')).toBe('meu\n')
        expect(readdirSync(outside).sort()).toEqual(['build.log', 'um.txt'])
      }
    })

    it(`ignorado dentro da junção que coincide com o arquivo do remoto não se perde (${mode})`, async (ctx) => {
      const { t, outside } = await folderSwappedForLink(ctx, mode)
      t.exclude('dois.txt')
      writeFileSync(join(outside, 'dois.txt'), 'meu\n')

      await expect(t.repo.checkoutAndUpdate('origin/x', mode)).rejects.toThrow()

      expect(readFileSync(join(outside, 'dois.txt'), 'utf8')).toBe('meu\n')
    })
  }

  describe('merge: o que a conferência de disco libera e o que ela recusa', () => {
    /** Na `x` atual, a local deixa de rastrear `a.txt` e o arquivo continua no disco, ignorado. */
    async function untrackedByLocal() {
      const t = await withRemote()
      await t.git('checkout', '-q', 'x')
      await t.git('rm', '-q', '--cached', 'a.txt')
      await t.git('commit', '-q', '-m', 'deixa de rastrear')
      t.exclude('a.txt')
      t.write('a.txt', 'meu\n')
      return t
    }

    it('arquivo que a local deixou de rastrear e o remoto não tocou: atualiza e o conteúdo fica', async () => {
      const t = await untrackedByLocal()
      await t.publish({ 'um.txt': '1\n' })

      expect((await t.repo.checkoutAndUpdate('origin/x', 'merge')).ok).toBe(true)
      expect(workingFiles(t.dir)).toMatchObject({ 'a.txt': 'meu\n', 'um.txt': '1\n' })
    })

    it('arquivo que a local deixou de rastrear e o remoto alterou: recusa e nada muda', async () => {
      const t = await untrackedByLocal()
      await t.publish({ 'a.txt': 'do remoto\n' })
      const before = await t.snapshot()

      expect(await messageOf(t.repo.checkoutAndUpdate('origin/x', 'merge'))).toContain('a.txt')
      expect(await t.snapshot()).toEqual(before)
    })

    /** `x` com a pasta rastreada `d/`, que o remoto então troca pelo arquivo `d`; a local diverge. */
    async function folderBecomesFile() {
      const t = await withRemote()
      await t.publish({ 'd/dentro.txt': 'i\n' })
      await t.repo.checkoutAndUpdate('origin/x', 'ff')
      await t.commitLocal({ 'local.txt': 'l\n' })
      await t.publish({ d: 'agora arquivo\n' }, ['d'])
      return t
    }

    it('pasta rastreada trocada por arquivo: atualiza', async () => {
      const t = await folderBecomesFile()
      expect((await t.repo.checkoutAndUpdate('origin/x', 'merge')).ok).toBe(true)
      expect(workingFiles(t.dir).d).toBe('agora arquivo\n')
    })

    it('pasta rastreada trocada por arquivo, com um ignorado dentro: recusa e nada se perde', async () => {
      const t = await folderBecomesFile()
      t.exclude('segredo')
      t.write('d/segredo', 'meu\n')
      const before = await t.snapshot()

      expect(await messageOf(t.repo.checkoutAndUpdate('origin/x', 'merge'))).toContain('d/segredo')
      expect(await t.snapshot()).toEqual(before)
    })

    it('link rastreado trocado por pasta: atualiza, sem escrever no destino do link', async (ctx) => {
      const t = await withRemote()
      const outside = tempDir()
      await t.git('checkout', '-q', 'x')
      // O git do Windows não registra junção como link e vem com core.symlinks desligado: sem isso não há o que commitar.
      await t.git('config', 'core.symlinks', 'true')
      linkOrSkip(ctx, outside, join(t.dir, 'atalho'), 'dir')
      await t.commit('link', {})
      await t.git('push', '-q', 'origin', 'x')
      await t.serverGit('pull', '-q', 'origin', 'x')
      // No servidor o link sai do índice e a pasta entra no lugar.
      await t.serverGit('checkout', '-q', 'x')
      await t.serverGit('rm', '-q', 'atalho')
      await t.publish({ 'atalho/dentro.txt': 'pasta\n' })
      await t.commit('local', { 'local.txt': 'l\n' })

      expect((await t.repo.checkoutAndUpdate('origin/x', 'merge')).ok).toBe(true)
      expect(lstatSync(join(t.dir, 'atalho')).isDirectory()).toBe(true)
      expect(readdirSync(outside)).toEqual([])
    })

    it('pasta renomeada na local: o arquivo novo do remoto fica no caminho dele e o ignorado não se perde', async () => {
      const t = await withRemote()
      await t.publish({ 'd/um.txt': lines('a', 'b', 'c') })
      await t.repo.checkoutAndUpdate('origin/x', 'ff')
      await t.git('mv', 'd', 'e')
      await t.git('commit', '-q', '-m', 'renomeia a pasta')
      t.exclude('e/novo.txt')
      t.write('e/novo.txt', 'meu\n')
      await t.publish({ 'd/novo.txt': 'do remoto\n' })

      expect((await t.repo.checkoutAndUpdate('origin/x', 'merge')).ok).toBe(true)
      expect(workingFiles(t.dir)).toMatchObject({ 'e/novo.txt': 'meu\n', 'd/novo.txt': 'do remoto\n' })
    })

    it('nome com caracteres de padrão do git é só um nome', async () => {
      const t = await withRemote()
      await t.commitLocal({ 'local.txt': 'l\n' })
      // O Windows não aceita "*" nem ":" em nome de arquivo.
      const names = process.platform === 'win32' ? ['item[1].txt'] : [':(top)x', 'item[1]*.txt']
      await t.publish(Object.fromEntries(names.map((name) => [name, 'do remoto\n'])))
      t.exclude('item*')
      for (const name of [...names, 'item1.txt']) t.write(name, 'meu\n')
      const before = await t.snapshot()

      const listed = (await messageOf(t.repo.checkoutAndUpdate('origin/x', 'merge'))).split('\n').slice(1)
      expect(listed).toEqual(names)
      expect(await t.snapshot()).toEqual(before)
    })

    // Só reprova sem a proteção onde o disco não diferencia maiúsculas (Windows e macOS no CI).
    it('ignorado que difere do arquivo do remoto só em maiúsculas não se perde', async () => {
      const t = await withRemote()
      await t.commitLocal({ 'local.txt': 'l\n' })
      await t.publish({ 'segredo.env': 'do remoto\n' })
      t.exclude('Segredo.env')
      t.write('Segredo.env', 'meu\n')

      await t.repo.checkoutAndUpdate('origin/x', 'merge').catch(() => undefined)

      expect(readFileSync(join(t.dir, 'Segredo.env'), 'utf8')).toBe('meu\n')
    })
  })

  it('clone que só acompanha a main traz o commit novo da branch', async () => {
    const t = await withRemote()
    await t.git('config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main')
    const tip = await t.publish({ 'um.txt': '1\n' })

    expect((await t.repo.checkoutAndUpdate('origin/x', 'ff')).ok).toBe(true)

    expect(await t.rev('x')).toBe(tip)
    expect(await t.rev('origin/x')).toBe(tip)
  })

  it.each(MODES)('merge.autoStash ligado na configuração não guarda nada no stash (%s)', async (mode) => {
    const t = await withRemote()
    if (mode === 'merge') await t.commitLocal({ 'local.txt': 'l\n' })
    await t.publish({ 'a.txt': 'do remoto\n' })
    await t.git('config', 'merge.autoStash', 'true')
    t.write('a.txt', 'sem commit\n')
    const before = await t.snapshot()
    const merges: string[][] = []
    const stop = onGitCommand((entry) => {
      if (entry.exitCode === undefined && entry.args.includes('merge')) merges.push(entry.args)
    })
    try {
      expect(await messageOf(t.repo.checkoutAndUpdate('origin/x', mode))).toContain('a.txt')
    } finally {
      stop()
    }
    expect(await t.snapshot()).toEqual(before)
    expect(merges).toHaveLength(1)
    // O git anterior ao 2.27 não conhece a opção.
    expect(merges[0]).not.toContain('--no-autostash')
  })

  describe('hook post-checkout que falha depois de o git já ter trocado', () => {
    /** Hook que sai com erro quando o HEAD chega onde `when` (um teste de shell sobre `$head`) disser. */
    const failWhen = (dir: string, when: string) =>
      writeFileSync(join(dir, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\nhead=$(git symbolic-ref -q HEAD)\n${when} && exit 1\nexit 0\n`, {
        mode: 0o755
      })

    it.each([
      { when: 'na ida', test: 'test "$head" = refs/heads/x' },
      { when: 'na ida e na volta', test: 'true' }
    ])('$when: volta para onde estava e mostra o erro do git', async ({ test }) => {
      const t = await withRemote()
      await t.publish({ 'um.txt': '1\n' })
      const before = await t.snapshot()
      failWhen(t.dir, test)

      const message = await messageOf(t.repo.checkoutAndUpdate('origin/x', 'ff'))

      expect(message).not.toContain('Não foi possível voltar')
      expect(await t.snapshot()).toEqual(before)
    })

    it.each([
      { where: 'numa branch', detached: false, test: 'test "$head" = refs/heads/main' },
      { where: 'destacado', detached: true, test: 'test -z "$head"' }
    ])('só na volta, HEAD $where: avisa só a recusa', async ({ detached, test }) => {
      const t = await withRemote()
      await t.publish({ 'a.txt': 'do remoto\n' })
      if (detached) await t.git('checkout', '-q', '--detach')
      t.write('a.txt', 'sem commit\n')
      const before = await t.snapshot()
      failWhen(t.dir, test)

      const message = await messageOf(t.repo.checkoutAndUpdate('origin/x', 'ff'))

      expect(message).toBe('Estes arquivos seriam sobrescritos. Faça commit, stash ou mova-os antes:\na.txt')
      expect(await t.snapshot()).toEqual(before)
    })
  })

  it('avanço rápido pedido numa divergente: aviso e volta', async () => {
    const t = await withRemote()
    await t.commitLocal({ 'local.txt': 'l\n' })
    await t.publish({ 'um.txt': '1\n' })
    const before = await t.snapshot()

    expect(await messageOf(t.repo.checkoutAndUpdate('origin/x', 'ff'))).toBe('Não dá para avançar rápido: as branches divergiram.')
    expect(await t.snapshot()).toEqual(before)
  })

  it('volta que também falha: a mensagem diz em que branch ficou', async () => {
    const t = await withRemote()
    await t.commit('só na main', { 'main.txt': 'm\n' })
    await t.publish({ 'a.txt': 'do remoto\n' })
    t.write('a.txt', 'sem commit\n')
    // O hook deixa um não rastreado no lugar de um arquivo da main: o git recusa a volta.
    writeFileSync(join(t.dir, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho intruso > main.txt\n', { mode: 0o755 })

    const message = await messageOf(t.repo.checkoutAndUpdate('origin/x', 'ff'))

    expect(message).toContain('a.txt')
    expect(message).toContain('Não foi possível voltar: você ficou na branch x.')
    expect(await t.current()).toBe('x')
    expect(workingFiles(t.dir)['a.txt']).toBe('sem commit\n')
  })

  it('mais de 10 arquivos na recusa: cita 10 e conta o resto', async () => {
    const t = await withRemote()
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${String(i).padStart(2, '0')}.txt`, 'remoto\n']))
    await t.publish(files)
    for (const path of Object.keys(files)) t.write(path, 'meu\n')

    for (const mode of MODES) {
      const listed = (await messageOf(t.repo.checkoutAndUpdate('origin/x', mode))).split('\n').slice(1)
      expect(listed).toEqual([...Object.keys(files).slice(0, 10), 'e outros 2'])
    }
  })

  it('local aberta em outro worktree: aviso com o caminho e nada muda', async () => {
    const t = await withRemote()
    const other = join(tempDir(), 'árvore de x')
    await t.git('worktree', 'add', '-q', other, 'x')
    await t.publish({ 'um.txt': '1\n' })
    const before = await t.snapshot()

    for (const run of [() => t.repo.checkout('x'), () => t.repo.checkout('origin/x'), () => t.repo.checkoutAndUpdate('origin/x', 'ff')]) {
      const message = await messageOf(run())
      expect(message).toMatch(/^A branch já está aberta no worktree .*árvore de x$/)
      expect(await t.snapshot()).toEqual(before)
    }
  })

  it('frase do git antigo para branch aberta em outro worktree também é traduzida', async () => {
    const t = await withRemote()
    // O git instalado usa a frase nova; o hook escreve a antiga na saída de erro de um checkout de verdade.
    const hook = `#!/bin/sh\necho "fatal: 'x' is already checked out at '/tmp/outra'" >&2\nexit 1\n`
    writeFileSync(join(t.dir, '.git', 'hooks', 'post-checkout'), hook, { mode: 0o755 })
    expect(await messageOf(t.repo.checkout('x'))).toBe('A branch já está aberta no worktree /tmp/outra')
  })

  it('operação em andamento: recusa antes do fetch', async () => {
    const t = await withRemote()
    await t.commitLocal({ 'a.txt': 'da x\n' })
    await t.commit('main', { 'a.txt': 'da main\n' })
    await runGit(t.dir, ['merge', 'x'], { okExitCodes: [1] })
    await t.publish({ 'um.txt': '1\n' })
    const tracked = await t.rev('origin/x')
    const before = await t.snapshot()

    expect(await messageOf(t.repo.checkoutAndUpdate('origin/x', 'merge'))).toBe(
      'Conclua ou aborte a operação em andamento antes de atualizar.'
    )
    expect(await t.snapshot()).toEqual(before)
    expect(await t.rev('origin/x')).toBe(tracked)
  })

  it('fetch que falha (branch apagada no servidor ou remoto inacessível) não muda nada', async () => {
    const t = await withRemote()
    const before = await t.snapshot()
    await t.serverGit('push', '-q', 'origin', '--delete', 'x')
    await expect(t.repo.checkoutAndUpdate('origin/x', 'ff')).rejects.toThrow()
    expect(await t.snapshot()).toEqual(before)

    await t.git('remote', 'set-url', 'origin', join(t.bare, 'nao-existe'))
    await expect(t.repo.checkoutAndUpdate('origin/x', 'ff')).rejects.toThrow()
    expect(await t.snapshot()).toEqual(before)
  })

  it('ref ou modo inválidos são recusados sem abrir processo', async () => {
    const t = await withRemote()
    await t.publish({ 'um.txt': '1\n' })
    const before = await t.snapshot()
    const started: string[][] = []
    const stop = onGitCommand((entry) => {
      if (entry.exitCode === undefined) started.push(entry.args)
    })
    try {
      const refs = ['', 'origin', 'origin/', '/x', '-origin/x', 'origin/-x', 'origin/x y', 'origin/x\0', 'origin/x:refs/heads/main']
      for (const bad of [':', '*', '?', '[', '\\', '^', '~']) refs.push(`origin/x${bad}`)
      for (const ref of refs) {
        await expect(t.repo.checkoutAndUpdate(ref, 'ff'), ref).rejects.toThrow(/^(Referência|Branch) inválida/)
      }
      for (const mode of ['', 'rebase', '--force']) {
        await expect(t.repo.checkoutAndUpdate('origin/x', mode as 'ff'), mode).rejects.toThrow('Referência inválida')
      }
    } finally {
      stop()
    }
    expect(started).toEqual([])
    expect(await t.snapshot()).toEqual(before)
  })

  it('HEAD adulterado que aponta para um nome começado por "-" é recusado antes do fetch', async () => {
    const t = await withRemote()
    await t.publish({ 'um.txt': '1\n' })
    const tracked = await t.rev('origin/x')
    writeFileSync(join(t.dir, '.git', 'HEAD'), 'ref: refs/heads/-f\n')

    await expect(t.repo.checkoutAndUpdate('origin/x', 'ff')).rejects.toThrow('Branch inválida')
    expect(await t.rev('origin/x')).toBe(tracked)
  })

  it('nome com barra e remoto que não é origin: atualiza pela remota pedida, sem trocar o upstream', async () => {
    const t = await withRemote('feature/y')
    const second = tempDir()
    await runGit(second, ['init', '-q', '--bare', '-b', 'main'])
    await t.repo.addRemote('upstream', second)
    await t.git('push', '-q', 'upstream', 'feature/y')
    await t.serverGit('remote', 'add', 'upstream', second)
    await t.serverGit('checkout', '-q', 'feature/y')
    writeFileSync(join(t.server, 'up.txt'), 'u\n')
    await t.serverGit('add', '-A')
    await t.serverGit('commit', '-q', '-m', 'upstream')
    await t.serverGit('push', '-q', 'upstream', 'feature/y')
    const tip = await t.serverGit('rev-parse', 'HEAD')

    expect((await t.repo.checkoutAndUpdate('upstream/feature/y', 'ff')).ok).toBe(true)

    expect(await t.current()).toBe('feature/y')
    expect(await t.rev('HEAD')).toBe(tip)
    expect((await t.git('rev-parse', '--abbrev-ref', '@{u}')).trim()).toBe('origin/feature/y')
  })
})

describe('checkout com remoto de barra no nome (#295)', () => {
  /** Além de `origin`, o remoto `my/remote` (outro bare) com `main` e `nova`, buscadas. */
  async function withSlashRemote() {
    const t = await withRemote()
    const second = tempDir()
    await runGit(second, ['init', '-q', '--bare', '-b', 'main'])
    await t.git('remote', 'add', 'my/remote', second)
    await t.git('push', '-q', 'my/remote', 'main', 'main:nova')
    await t.git('fetch', '-q', 'my/remote')
    const config = async (key: string) => (await t.git('config', key)).trim()
    const locals = async () => (await t.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n').filter(Boolean)
    return { ...t, second, config, locals }
  }

  it('sem local, cria `nova` acompanhando `my/remote/nova`', async () => {
    const t = await withSlashRemote()
    await t.repo.checkout('my/remote/nova')
    expect(await t.current()).toBe('nova')
    expect(await t.config('branch.nova.remote')).toBe('my/remote')
    expect(await t.config('branch.nova.merge')).toBe('refs/heads/nova')
    expect(await t.locals()).toEqual(['main', 'nova', 'x'])
  })

  it('com a local, só troca para ela', async () => {
    const t = await withSlashRemote()
    await t.git('checkout', '-q', 'x')
    await t.repo.checkout('my/remote/main')
    expect(await t.current()).toBe('main')
    expect(await t.locals()).toEqual(['main', 'x'])
  })

  it('checkoutAndUpdate busca no remoto certo e avança a local', async () => {
    const t = await withSlashRemote()
    await t.serverGit('remote', 'add', 'second', t.second)
    await t.serverGit('checkout', '-q', 'main')
    writeFileSync(join(t.server, 'novo.txt'), 'n\n')
    await t.serverGit('add', '-A')
    await t.serverGit('commit', '-q', '-m', 'no segundo')
    await t.serverGit('push', '-q', 'second', 'main')
    const tip = await t.serverGit('rev-parse', 'HEAD')
    await t.git('checkout', '-q', 'x')

    expect((await t.repo.checkoutAndUpdate('my/remote/main', 'ff')).ok).toBe(true)

    expect(await t.current()).toBe('main')
    expect(await t.rev('HEAD')).toBe(tip)
    expect(await t.config('branch.main.remote')).toBe('origin')
  })

  it('em `origin`, a local criada acompanha a remota como antes', async () => {
    const t = await withSlashRemote()
    await t.git('update-ref', 'refs/remotes/origin/feature/z', 'HEAD')
    await t.repo.checkout('origin/feature/z')
    expect(await t.current()).toBe('feature/z')
    expect(await t.config('branch.feature/z.remote')).toBe('origin')
    expect(await t.config('branch.feature/z.merge')).toBe('refs/heads/feature/z')
  })

  it('remota cuja local começaria por "-" é recusada sem mudar nada', async () => {
    const t = await withSlashRemote()
    await t.git('update-ref', 'refs/remotes/my/remote/-f', 'HEAD')
    const before = await t.snapshot()
    expect(await messageOf(t.repo.checkout('my/remote/-f'))).toBe('Branch inválida: "-f"')
    expect(await t.snapshot()).toEqual(before)
  })
})

describe('junção no caminho de um arquivo novo (troca e merge comum)', () => {
  type Remote = Awaited<ReturnType<typeof withRemote>>

  /**
   * Na `main`, uma junção ignorada em `link` leva a uma pasta de fora, e a `x` local (ou o que `arrange` montar) tem um
   * arquivo dentro desse caminho. Para o git do Windows a junção é pasta comum: ele gravaria o arquivo novo através
   * dela, fora do repositório.
   */
  async function withJunction(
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
  async function expectRefusedOnWindows(run: () => Promise<unknown>, t: Remote, outside: string, link = 'cache') {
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

  const refused: (Parameters<typeof withJunction>[1] & { name: string; run: (t: Remote) => Promise<unknown> })[] = [
    { name: 'checkout de uma branch local', run: (t) => t.repo.checkout('x') },
    { name: 'checkout com um arquivo de mesmo nome do lado de fora', content: 'meu\n', run: (t) => t.repo.checkout('x') },
    {
      name: 'checkout de uma remota sem local, que cria a local',
      arrange: async (t) => {
        await t.publish({ 'cache/item.txt': 'da x\n' })
        await t.git('fetch', '-q', 'origin')
        await t.git('branch', '-q', '-D', 'x')
      },
      run: (t) => t.repo.checkout('origin/x')
    },
    { name: 'checkout de um commit, com o HEAD destacado', run: async (t) => t.repo.checkout(await t.rev('x')) },
    {
      // A branch vence no checkout: olhar a tag, que está na `main`, não acharia arquivo novo nenhum.
      name: 'checkout de uma branch com uma tag de mesmo nome na main',
      arrange: async (t) => {
        await t.commitLocal({ 'cache/item.txt': 'da x\n' })
        await t.git('tag', 'x', 'main')
      },
      run: (t) => t.repo.checkout('x')
    },
    // O arquivo já está na local: quem gravaria é a troca que vem antes da atualização.
    ...MODES.map((mode) => ({
      name: `trocar e atualizar (${mode}) com o arquivo já na local`,
      arrange: async (t: Remote) => {
        await t.commitLocal({ 'cache/item.txt': 'da x\n' })
        await t.git('push', '-q', 'origin', 'x')
      },
      run: (t: Remote) => t.repo.checkoutAndUpdate('origin/x', mode)
    })),
    { name: 'merge em avanço rápido', run: (t) => t.repo.merge('x') },
    {
      name: 'merge com a main divergida',
      arrange: async (t) => {
        await t.commitLocal({ 'cache/item.txt': 'da x\n' })
        await t.commit('só na main', { 'main.txt': 'm\n' })
      },
      run: (t) => t.repo.merge('x')
    },
    { name: 'merge sem avanço rápido', run: (t) => t.repo.merge('x', undefined, true) },
    { name: 'merge em outra branch, em que a troca é quem gravaria', run: (t) => t.repo.merge('main', 'x') },
    {
      name: 'checkout a partir de uma branch sem commit',
      arrange: async (t) => {
        await t.commitLocal({ 'cache/item.txt': 'da x\n' })
        await t.git('checkout', '-q', '--orphan', 'vazia')
        await t.git('rm', '-rfq', '.')
      },
      run: (t) => t.repo.checkout('x')
    },
    {
      name: 'arquivo novo numa subpasta da junção',
      arrange: (t) => t.commitLocal({ 'cache/sub/item.txt': 'da x\n' }),
      run: (t) => t.repo.checkout('x')
    },
    {
      name: 'junção numa pasta mais funda',
      link: 'dir/cache',
      arrange: async (t) => {
        await t.commit('pasta', { 'dir/a.txt': 'a\n' })
        await t.commitLocal({ 'dir/cache/item.txt': 'da x\n' })
      },
      run: (t) => t.repo.checkout('x')
    },
    {
      // Sem local nem ref com esse nome: é o git que acha a remota e cria a local.
      name: 'checkout pelo nome de uma branch que só existe no remoto',
      arrange: async (t) => {
        await t.serverGit('checkout', '-q', '-b', 'novo')
        await t.publish({ 'cache/item.txt': 'do remoto\n' }, [], 'novo')
        await t.git('fetch', '-q', 'origin')
      },
      run: (t) => t.repo.checkout('novo')
    },
    // Com duas bases, o diff contra uma só daria o arquivo por intocado.
    ...(['b1', 'b2'] as const).map((newer) => ({
      name: `merge com histórico cruzado (${newer} mais novo)`,
      arrange: (t: Remote) => crissCross(t, newer),
      run: (t: Remote) => t.repo.merge('x')
    })),
    {
      // Sem branch `v1`, o git lê o nome como tag.
      name: 'merge em um destino que é tag',
      arrange: async (t) => {
        await t.commitLocal({ 'cache/item.txt': 'da x\n' })
        await t.git('tag', 'v1', 'x')
      },
      run: (t) => t.repo.merge('main', 'v1')
    },
    {
      // A ida não grava nada em cache/, mas a volta, depois da recusa pelo a.txt, gravaria.
      name: 'atualizar saindo de uma branch cuja pasta foi só tirada do índice',
      arrange: async (t) => {
        await t.commit('pasta', { 'cache/item.txt': 'da main\n' })
        await t.git('rm', '-q', '-r', '--cached', 'cache')
        rmSync(join(t.dir, 'cache'), { recursive: true })
        await t.publish({ 'a.txt': 'do remoto\n' })
        t.write('a.txt', 'sem commit\n')
      },
      run: (t) => t.repo.checkoutAndUpdate('origin/x', 'ff')
    }
  ]

  for (const { name, run, ...options } of refused) {
    it(`não grava através da junção: ${name}`, async (ctx) => {
      const { t, outside } = await withJunction(ctx, options)
      await expectRefusedOnWindows(() => run(t), t, outside, options.link)
    })
  }

  for (const newer of ['b1', 'b2'] as const) {
    it(`atualizar com histórico cruzado não sobrescreve um ignorado (${newer} mais novo)`, async () => {
      const t = await withRemote()
      await crissCross(t, newer)
      await t.git('push', '-q', 'origin', 'x')
      await t.git('branch', '-q', '-f', 'x', 'main')
      t.exclude('cache')
      t.write('cache/item.txt', 'meu\n')

      const message = await messageOf(t.repo.checkoutAndUpdate('origin/x', 'merge'))

      expect(message).toContain('cache/item.txt')
      expect(readFileSync(join(t.dir, 'cache', 'item.txt'), 'utf8')).toBe('meu\n')
    })
  }

  it('checkout de uma remota sem local, com uma tag de mesmo nome: vem a remota, não a tag', async () => {
    const t = await withRemote()
    await t.commitLocal({ 'cache/item.txt': 'da tag\n' })
    await t.git('tag', 'origin/x', 'x')
    await t.git('branch', '-q', '-D', 'x')

    await t.repo.checkout('origin/x')

    expect(await t.current()).toBe('x')
    expect(await t.rev('HEAD')).toBe(await t.rev('refs/remotes/origin/x'))
    expect((await t.git('for-each-ref', '--format=%(upstream)', 'refs/heads/x')).trim()).toBe('refs/remotes/origin/x')
    expect(existsSync(join(t.dir, 'cache'))).toBe(false)
  })

  /** A pasta rastreada `d` sai do disco e entra uma junção para uma pasta de fora que já tem o mesmo um.txt. */
  function swapForLink(ctx: TestContext, t: Remote) {
    const outside = tempDir()
    writeFileSync(join(outside, 'um.txt'), '1\n')
    rmSync(join(t.dir, 'd'), { recursive: true })
    linkOrSkip(ctx, outside, join(t.dir, 'd'), 'junction')
    return outside
  }

  // Junção no lugar de pasta com arquivos rastreados é escolha de quem usa o repositório (ver `looseLinks`): no Windows
  // a operação segue; fora dele é o próprio git que recusa.
  const accepted = [
    { name: 'checkout', diverged: false, branch: 'x', run: (t: Remote) => t.repo.checkout('x') },
    ...[false, true].map((diverged) => ({
      name: diverged ? 'merge com a main divergida' : 'merge em avanço rápido',
      diverged,
      branch: 'main',
      run: async (t: Remote) => expect((await t.repo.merge('x')).ok).toBe(true)
    }))
  ]

  for (const { name, diverged, branch, run } of accepted) {
    it(`junção no lugar de uma pasta rastreada não vira recusa: ${name}`, async (ctx) => {
      const t = await withRemote()
      await t.commit('pasta', { 'd/um.txt': '1\n' })
      await t.git('branch', '-f', 'x', 'main')
      await t.commitLocal({ 'd/dois.txt': '2\n' })
      if (diverged) await t.commit('só na main', { 'main.txt': 'm\n' })
      const outside = swapForLink(ctx, t)

      if (process.platform === 'win32') {
        await run(t)
        expect(await t.current()).toBe(branch)
        expect(readFileSync(join(outside, 'dois.txt'), 'utf8')).toBe('2\n')
      } else {
        await expect(run(t)).rejects.toThrow()
        expect(lstatSync(join(t.dir, 'd')).isSymbolicLink()).toBe(true)
        expect(workingFiles(outside)).toEqual({ 'um.txt': '1\n' })
      }
    })
  }

  it('atualização recusada depois de sair de uma branch com junção em pasta rastreada: volta', async (ctx) => {
    const t = await withRemote()
    // Só a `main` tem a pasta: voltar para ela grava o um.txt outra vez, e a junção de antes não pode barrar a volta.
    await t.commit('pasta', { 'd/um.txt': '1\n' })
    const outside = swapForLink(ctx, t)
    await t.publish({ 'a.txt': 'do remoto\n' })
    t.write('a.txt', 'sem commit\n')

    const message = await messageOf(t.repo.checkoutAndUpdate('origin/x', 'ff'))

    if (process.platform === 'win32') {
      // Ao sair da `main`, o git de lá apaga o um.txt rastreado através da junção e a desfaz; a volta recria a pasta de
      // verdade. O conteúdo rastreado fica no repositório, e nada novo aparece do lado de fora.
      expect(lstatSync(join(t.dir, 'd')).isSymbolicLink()).toBe(false)
      expect(readFileSync(join(t.dir, 'd', 'um.txt'), 'utf8')).toBe('1\n')
      expect(workingFiles(outside)).toEqual({})
      expect(message).toContain('a.txt')
      expect(await t.current()).toBe('main')
      expect((await t.git('status', '--porcelain')).trimEnd()).toBe(' M a.txt')
    } else {
      expect(workingFiles(outside)).toEqual({ 'um.txt': '1\n' })
      // Aqui o link é um arquivo no lugar da pasta, e o próprio git recusa: o recente já na ida, o antigo só na volta (e a
      // mensagem avisa que ficou na x).
      const stayed = message.includes('Não foi possível voltar: você ficou na branch x.')
      expect(await t.current()).toBe(stayed ? 'x' : 'main')
      expect(lstatSync(join(t.dir, 'd')).isSymbolicLink()).toBe(true)
    }
  })

  it('merge: pasta que a local deixou de rastrear e a x não tocou não impede', async (ctx) => {
    const { t, outside } = await withJunction(ctx, {
      content: 'meu\n',
      arrange: async (t) => {
        await t.commit('pasta', { 'cache/item.txt': 'base\n' })
        await t.git('branch', '-f', 'x', 'main')
        await t.git('rm', '-q', '-r', 'cache')
        await t.git('commit', '-q', '-m', 'deixa de rastrear')
        await t.commitLocal({ 'outro.txt': 'o\n' })
      }
    })

    expect((await t.repo.merge('x')).ok).toBe(true)

    expect(workingFiles(outside)).toEqual({ 'item.txt': 'meu\n' })
    expect(lstatSync(join(t.dir, 'cache')).isSymbolicLink()).toBe(true)
  })

  for (const operation of ['checkout', 'merge'] as const) {
    it(`junção que nada tem com o que muda não impede o ${operation}`, async (ctx) => {
      const { t, outside } = await withJunction(ctx, { content: 'meu\n', arrange: (t) => t.commitLocal({ 'outro.txt': 'o\n' }) })

      await t.repo[operation]('x')

      expect(readFileSync(join(t.dir, 'outro.txt'), 'utf8')).toBe('o\n')
      expect(workingFiles(outside)).toEqual({ 'item.txt': 'meu\n' })
      expect(lstatSync(join(t.dir, 'cache')).isSymbolicLink()).toBe(true)
    })
  }
})
