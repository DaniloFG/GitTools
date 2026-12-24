// No Windows o git trata a junção como pasta comum e grava o arquivo novo através dela, fora do repositório. A troca
// de branch e o merge comum já recusam (`checkoutRemote.test.ts`); aqui estão as outras operações que escrevem na
// pasta de trabalho. Fora do Windows o git vê um link e não grava através dele, com uma exceção, o `apply --3way` (trazer
// alterações ou linhas): a pasta externa intacta vale em todo sistema, e a mensagem da recusa só é exigida no win32,
// menos no que o patch grava (mais abaixo), recusado em todo sistema.
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { linkOrSkip } from './helpers'
import { expectRefusedOnWindows, messageOf, tempDir, withJunction, withRemote, workingFiles, type Remote } from './support/junction'

const ITEM = 'cache/item.txt'

interface Case {
  name: string
  /** O estado antes de a junção existir; sem ele, a `x` local ganha um commit com o `cache/item.txt`. */
  arrange?: (t: Remote) => Promise<unknown>
  run: (t: Remote) => Promise<unknown>
  /** Onde fica a junção; sem ele, em `cache`. */
  link?: string
}

/** Tira a pasta do disco: a junção entra no lugar dela, e o `symlink` falha se ela ainda existir. */
function removeCache(t: Remote) {
  rmSync(join(t.dir, 'cache'), { recursive: true, force: true })
}

/** Na `main`, um commit que cria o arquivo e outro que o apaga: a árvore de hoje não o tem, o histórico sim. */
async function addedThenRemoved(t: Remote) {
  await t.commit('cria', { [ITEM]: 'da main\n' })
  await t.git('rm', '-q', '-r', 'cache')
  await t.git('commit', '-q', '-m', 'apaga')
}

/** `cache/item.txt` não rastreado (`stash push -u`) ou novo no stage, guardado antes de a junção existir. */
async function stashed(t: Remote, staged: boolean) {
  t.write(ITEM, 'do stash\n')
  if (staged) await t.git('add', ITEM)
  await t.git('stash', 'push', '-q', ...(staged ? [] : ['-u']))
  removeCache(t)
}

/** A atual é a `x`, que acompanha a `origin/x`; o arquivo só existe no remoto até o `pull` buscar. */
async function remoteHasItem(t: Remote, { rebase, diverged }: { rebase: boolean; diverged: boolean }) {
  await t.publish({ [ITEM]: 'do remoto\n' })
  await t.git('checkout', '-q', 'x')
  if (diverged) await t.commit('local', { 'local.txt': 'l\n' })
  await t.git('config', 'pull.rebase', String(rebase))
}

/** `cache/item.txt` está no HEAD, mas foi só tirado do índice: o `reset --hard` interno de cada operação o recria. */
async function removeFromIndex(t: Remote) {
  await t.git('rm', '-q', '-r', '--cached', 'cache')
  removeCache(t)
}

/** A `main` cria o arquivo; a `up` sai dali com outro arquivo, e a `main` segue com o dela se `diverged`. */
async function forked(t: Remote, diverged = false) {
  await t.commit('pasta', { [ITEM]: 'da main\n' })
  await t.git('checkout', '-q', '-b', 'up')
  await t.commit('na up', { 'up.txt': 'u\n' })
  await t.git('checkout', '-q', 'main')
  if (diverged) await t.commit('só na main', { 'main.txt': 'm\n' })
}

/** Na `x`, `d` é um arquivo e depois vira a pasta de `d/cache/item.txt`. A `d` fica no disco para a junção entrar nela. */
async function fileBecameFolder(t: Remote) {
  await t.commitLocal({ d: 'arquivo\n' })
  await t.git('checkout', '-q', 'x')
  await t.git('rm', '-q', 'd')
  await t.commit('pasta', { 'd/cache/item.txt': 'da x\n' })
  await t.git('checkout', '-q', 'main')
  mkdirSync(join(t.dir, 'd'))
}

const refused: Case[] = [
  {
    name: 'createBranch com checkout a partir do sha',
    run: async (t) => t.repo.createBranch('nova', await t.rev('x'), true)
  },
  { name: 'createBranch com checkout a partir do nome da branch', run: (t) => t.repo.createBranch('nova', 'x', true) },
  {
    // No `checkout -b` a branch vence a tag de mesmo nome: olhar a tag, que está na `main`, não acharia nada novo.
    name: 'createBranch com checkout, com uma tag de mesmo nome na main',
    arrange: async (t) => {
      await t.commitLocal({ [ITEM]: 'da x\n' })
      await t.git('tag', 'x', 'main')
    },
    run: (t) => t.repo.createBranch('nova', 'x', true)
  },
  { name: 'reset hard para um commit com o arquivo', run: async (t) => t.repo.resetTo(await t.rev('x'), 'hard') },
  {
    // O HEAD não muda, mas o `reset --hard` recria o que foi só tirado do índice.
    name: 'reset hard no próprio HEAD, com a pasta só tirada do índice',
    arrange: async (t) => {
      await t.commit('pasta', { [ITEM]: 'da main\n' })
      await t.git('rm', '-q', '-r', '--cached', 'cache')
      removeCache(t)
    },
    run: async (t) => t.repo.resetTo(await t.rev('HEAD'), 'hard')
  },
  { name: 'cherry-pick de um commit', run: async (t) => t.repo.cherryPickCommits('main', [await t.rev('x')]) },
  {
    // A recusa tem de vir antes do primeiro commit: parar no meio já teria mexido na `main`.
    name: 'cherry-pick de dois commits em que só o segundo traz o arquivo',
    arrange: async (t) => {
      await t.commitLocal({ 'outro.txt': 'o\n' })
      await t.commitLocal({ [ITEM]: 'da x\n' })
    },
    run: async (t) => t.repo.cherryPickCommits('main', [await t.rev('x~1'), await t.rev('x')])
  },
  {
    // Conflito modify/delete: a `main` não tem mais o arquivo, e o git grava a versão do commit no disco.
    name: 'cherry-pick de uma modificação em arquivo que a main apagou',
    arrange: async (t) => {
      await t.commit('cria', { [ITEM]: 'base\n' })
      await t.git('branch', '-q', '-f', 'x', 'main')
      await t.commitLocal({ [ITEM]: 'mudado na x\n' })
      await t.git('rm', '-q', '-r', 'cache')
      await t.git('commit', '-q', '-m', 'apaga')
    },
    run: async (t) => t.repo.cherryPickCommits('main', [await t.rev('x')])
  },
  { name: 'cherry-pick sem commit', run: async (t) => t.repo.cherryPickCommits('main', [await t.rev('x')], { noCommit: true }) },
  {
    name: 'cherry-pick de um commit de merge',
    arrange: async (t) => {
      await t.git('checkout', '-q', '-b', 'lado', 'x')
      await t.commit('lado', { [ITEM]: 'do lado\n' })
      await t.git('checkout', '-q', 'x')
      await t.git('merge', '-q', '--no-ff', '--no-edit', 'lado')
      await t.git('checkout', '-q', 'main')
    },
    run: async (t) => t.repo.cherryPickCommits('main', [await t.rev('x')])
  },
  {
    name: 'trazer o arquivo de um commit (versão)',
    run: async (t) => t.repo.cherryPickFiles('main', [await t.rev('x')], [ITEM], 'version')
  },
  {
    name: 'trazer o arquivo de um commit (alterações)',
    run: async (t) => t.repo.cherryPickFiles('main', [await t.rev('x')], [ITEM], 'changes')
  },
  {
    name: 'trazer linhas de um arquivo novo',
    run: async (t) => t.repo.cherryPickLines('main', { kind: 'commit', sha: await t.rev('x') }, ITEM, ['0:0'])
  },
  {
    name: 'aplicar linhas de um arquivo novo',
    run: async (t) => t.repo.applyLines({ kind: 'commit', sha: await t.rev('x') }, ITEM, ['0:0'], 'apply')
  },
  {
    name: 'revert de um commit que apagou o arquivo',
    arrange: addedThenRemoved,
    run: async (t) => t.repo.revertCommit(await t.rev('main'))
  },
  {
    name: 'rebase da main divergida sobre a x',
    arrange: async (t) => {
      await t.commitLocal({ [ITEM]: 'da x\n' })
      await t.commit('só na main', { 'main.txt': 'm\n' })
    },
    run: (t) => t.repo.rebase('main', 'x')
  },
  { name: 'rebase da main atrás da x (avanço)', run: (t) => t.repo.rebase('main', 'x') },
  {
    // O arquivo não está na `main`, que é o destino: quem grava é a repetição do commit da `y`.
    name: 'rebase de outra branch em que um commit traz o arquivo',
    arrange: async (t) => {
      await t.git('checkout', '-q', '-b', 'y')
      await t.commit('na y', { [ITEM]: 'da y\n' })
      await t.git('checkout', '-q', 'main')
      await t.commit('só na main', { 'main.txt': 'm\n' })
    },
    run: (t) => t.repo.rebase('y', 'main')
  },
  {
    // `main~1` apaga o arquivo que a base (`main~2`) tem: descartá-lo faz o git voltar à base, que grava. Com `reword`
    // não serviria: ele vira um `pick`, o git avança direto até esse commit e a base nunca vai para o disco.
    name: 'rebase interativo que volta a uma base com o arquivo',
    arrange: async (t) => {
      await addedThenRemoved(t)
      await t.commit('depois', { 'main.txt': 'm\n' })
    },
    run: async (t) =>
      t.repo.interactiveRebase(await t.rev('main~2'), [
        { sha: await t.rev('main~1'), action: 'drop' },
        { sha: await t.rev('main'), action: 'pick' }
      ])
  },
  {
    // Nem o HEAD nem a base têm o arquivo: ele nasce e morre dentro dos passos.
    name: 'rebase interativo em que o arquivo nasce e morre nos passos',
    arrange: addedThenRemoved,
    run: async (t) =>
      t.repo.interactiveRebase(await t.rev('main~2'), [
        { sha: await t.rev('main~1'), action: 'reword', message: 'cria de novo' },
        { sha: await t.rev('main'), action: 'pick' }
      ])
  },
  {
    name: 'rebase interativo desde a raiz',
    arrange: addedThenRemoved,
    run: async (t) =>
      t.repo.interactiveRebase(null, [
        { sha: await t.rev('main~2'), action: 'pick' },
        { sha: await t.rev('main~1'), action: 'reword', message: 'cria de novo' },
        { sha: await t.rev('main'), action: 'pick' }
      ])
  },
  ...[false, true].flatMap((staged) =>
    [false, true].map((pop) => ({
      name: `stash ${pop ? 'pop' : 'apply'} de um arquivo ${staged ? 'novo no stage' : 'não rastreado'}`,
      arrange: (t: Remote) => stashed(t, staged),
      run: (t: Remote) => t.repo.stashApply(0, pop)
    }))
  ),
  {
    name: 'pull em avanço rápido',
    arrange: (t) => remoteHasItem(t, { rebase: false, diverged: false }),
    run: (t) => t.repo.pull()
  },
  {
    name: 'pull com merge e branch divergida',
    arrange: (t) => remoteHasItem(t, { rebase: false, diverged: true }),
    run: (t) => t.repo.pull()
  },
  {
    name: 'pull com rebase e branch divergida',
    arrange: (t) => remoteHasItem(t, { rebase: true, diverged: true }),
    run: (t) => t.repo.pull()
  },
  { name: 'restaurar o arquivo de um commit', run: async (t) => t.repo.restoreFile(await t.rev('x'), ITEM) },
  {
    name: 'trazer (versão) um caminho que era arquivo e virou pasta',
    link: 'd/cache',
    arrange: fileBecameFolder,
    run: async (t) => t.repo.cherryPickFiles('main', [await t.rev('x~1'), await t.rev('x')], ['d'], 'version')
  },
  {
    name: 'restaurar um caminho que era arquivo e virou pasta',
    link: 'd/cache',
    arrange: fileBecameFolder,
    run: async (t) => t.repo.restoreFile(await t.rev('x'), 'd')
  },
  {
    // O merge recriado volta à `side`, que ainda tem o arquivo: só a diferença do merge contra a `topic` o mostra.
    name: 'rebase que recria os merges e volta a uma árvore com o arquivo',
    arrange: async (t) => {
      await addedThenRemoved(t)
      await t.git('checkout', '-q', '-b', 'side', 'main~1')
      await t.commit('na side', { 'side.txt': 's\n' })
      await t.git('checkout', '-q', '-b', 'topic', 'main')
      await t.commit('na topic', { 'topic.txt': 't\n' })
      await t.git('merge', '-q', '--no-ff', '--no-edit', 'side')
      await t.git('checkout', '-q', 'main')
      await t.commit('só na main', { 'main.txt': 'm\n' })
      await t.git('config', 'rebase.rebaseMerges', 'true')
      removeCache(t)
    },
    run: (t) => t.repo.rebase('topic', 'main')
  },
  {
    // Com o HEAD na `main`, nenhum commit do intervalo mexe no arquivo: ele já vinha na árvore de onde a `topic` saiu.
    name: 'rebase que recria os merges de outra branch, com o arquivo só na árvore antiga dela',
    arrange: async (t) => {
      await t.commit('cria', { [ITEM]: 'da main\n' })
      await t.git('checkout', '-q', '-b', 'side')
      await t.commit('na side', { 'side.txt': 's\n' })
      await t.git('checkout', '-q', 'main')
      await t.commit('depois', { 'depois.txt': 'd\n' })
      await t.git('checkout', '-q', '-b', 'topic')
      await t.commit('na topic', { 'topic.txt': 't\n' })
      await t.git('merge', '-q', '--no-ff', '--no-edit', 'side')
      await t.git('checkout', '-q', 'main')
      await t.git('rm', '-q', '-r', 'cache')
      await t.git('commit', '-q', '-m', 'apaga')
      await t.git('config', 'rebase.rebaseMerges', 'true')
      removeCache(t)
    },
    run: (t) => t.repo.rebase('topic', 'main')
  },
  {
    name: 'rebase interativo (autostash) com a pasta só tirada do índice',
    arrange: async (t) => {
      await forked(t, true)
      await removeFromIndex(t)
    },
    run: async (t) =>
      t.repo.interactiveRebase(await t.rev('main~1'), [{ sha: await t.rev('main'), action: 'reword', message: 'novo' }])
  },
  {
    name: 'rebase com autoStash e a pasta só tirada do índice',
    arrange: async (t) => {
      await forked(t, true)
      await t.git('config', 'rebase.autoStash', 'true')
      await removeFromIndex(t)
    },
    run: (t) => t.repo.rebase('main', 'up')
  },
  {
    name: 'merge em avanço rápido com autoStash e a pasta só tirada do índice',
    arrange: async (t) => {
      await forked(t)
      await t.git('config', 'merge.autoStash', 'true')
      await removeFromIndex(t)
    },
    run: (t) => t.repo.merge('up')
  },
  {
    name: 'pull em avanço rápido com autoStash e a pasta só tirada do índice',
    arrange: async (t) => {
      await forked(t)
      await t.git('config', 'branch.main.remote', '.')
      await t.git('config', 'branch.main.merge', 'refs/heads/up')
      await t.git('config', 'pull.rebase', 'false')
      await t.git('config', 'merge.autoStash', 'true')
      await removeFromIndex(t)
    },
    run: (t) => t.repo.pull()
  },
  {
    name: 'stash com a pasta só tirada do índice',
    arrange: async (t) => {
      await forked(t)
      await removeFromIndex(t)
    },
    run: (t) => t.repo.stash()
  },
  {
    // A partir do git 2.44, `fetch.all` faria o `FETCH_HEAD` começar pelo `fork`, que não tem o arquivo.
    name: 'pull com fetch.all e outro remoto antes do origin',
    arrange: async (t) => {
      await remoteHasItem(t, { rebase: false, diverged: false })
      const fork = tempDir()
      await t.git('clone', '-q', '--bare', t.dir, fork)
      await t.git('remote', 'remove', 'origin')
      await t.git('remote', 'add', 'fork', fork)
      await t.git('remote', 'add', 'origin', t.bare)
      await t.git('fetch', '-q', 'origin')
      await t.git('branch', '-q', '-u', 'origin/x')
      await t.git('config', 'fetch.all', 'true')
    },
    run: (t) => t.repo.pull()
  }
]

/** O que a recusa também não pode mexer: nenhuma branch criada ou movida, nada na área de trabalho, stash guardado. */
const state = async (t: Remote) => ({
  locals: await t.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
  status: await t.git('status', '--porcelain'),
  stash: await t.git('stash', 'list')
})

describe('junção no caminho de um arquivo novo: as outras operações recusam no Windows', () => {
  for (const { name, arrange, run, link } of refused) {
    // Uma operação que devolve `{ ok: false }` em vez de lançar já gravou: conta como falha da recusa.
    it(`não grava através da junção: ${name}`, async (ctx) => {
      const { t, outside } = await withJunction(ctx, { arrange, link })
      const before = await state(t)

      await expectRefusedOnWindows(() => run(t), t, outside, link)

      if (process.platform === 'win32') expect(await state(t)).toEqual(before)
    })
  }
})

// O `apply --3way` grava através do link em todo sistema, e o patch pode trazer caminhos que não foram pedidos.
describe('junção no caminho de um arquivo que não foi pedido: trazer alterações recusa em todo sistema', () => {
  /** Na `x`, `cache` é uma pasta num commit e um arquivo no seguinte. */
  async function folderBecameFile(t: Remote) {
    await t.commitLocal({ [ITEM]: 'da x\n' })
    await t.git('checkout', '-q', 'x')
    await t.git('rm', '-q', '-r', 'cache')
    await t.commit('vira arquivo', { cache: 'arquivo\n' })
    await t.git('checkout', '-q', 'main')
  }

  const cases = [
    { name: 'o caminho pedido é uma pasta no commit', arrange: undefined, revs: ['x'], paths: ['cache'] },
    { name: 'o caminho é pasta num commit e arquivo no outro', arrange: folderBecameFile, revs: ['x~1', 'x'], paths: [ITEM, 'cache'] }
  ]

  for (const { name, arrange, revs, paths } of cases) {
    it(`não grava através da junção: ${name}`, async (ctx) => {
      const { t, outside } = await withJunction(ctx, { arrange })
      const shas = await Promise.all(revs.map((rev) => t.rev(rev)))
      const before = await state(t)

      const [message, ...listed] = (await messageOf(t.repo.cherryPickFiles('main', shas, paths, 'changes'))).split('\n')

      expect(message).toContain('seriam sobrescritos')
      expect(listed).toEqual(['cache'])
      expect(workingFiles(outside)).toEqual({})
      expect(lstatSync(join(t.dir, 'cache')).isSymbolicLink()).toBe(true)
      expect(await state(t)).toEqual(before)
    })
  }
})

// `restoreFileFromCommit` confere o caminho real da pasta-mãe antes de chamar o git, e isso resolve a junção também no
// Windows: recusa em toda plataforma, com outra mensagem, e por isso fica fora da tabela acima.
describe('junção no caminho de um arquivo novo: pôr o arquivo como num commit já recusa', () => {
  const versions = [
    { which: 'this', ref: 'x', arrange: undefined },
    { which: 'before', ref: 'main', arrange: addedThenRemoved }
  ] as const

  for (const { which, ref, arrange } of versions) {
    it(`não grava através da junção ('${which}')`, async (ctx) => {
      const { t, outside } = await withJunction(ctx, { arrange })

      await expect(t.repo.restoreFileFromCommit(await t.rev(ref), ITEM, which)).rejects.toThrow('Caminho fora do repositório.')

      expect(workingFiles(outside)).toEqual({})
      expect(lstatSync(join(t.dir, 'cache')).isSymbolicLink()).toBe(true)
    })
  }
})

/** Confere que a operação deu certo e devolveu um resultado sem conflito. */
async function succeeds(run: Promise<{ ok: boolean }>) {
  expect((await run).ok).toBe(true)
}

interface Accepted {
  name: string
  arrange?: (t: Remote) => Promise<unknown>
  /** Roda a operação e confere o efeito dela. */
  run: (t: Remote) => Promise<unknown>
}

/** Um nome que, lido como padrão do git, também casaria com o `cache/item.txt`. */
const GLOB = '[c]ache/item.txt'

/** O pedido é só o arquivo da pasta `[c]ache`: o outro não vem junto, nem para o índice nem através da junção. */
const literalName = (name: string, run: (t: Remote, sha: string) => Promise<unknown>): Accepted => ({
  name,
  arrange: (t) => t.commitLocal({ [ITEM]: 'da x\n', [GLOB]: 'literal\n' }),
  run: async (t) => {
    await run(t, await t.rev('x'))
    expect(readFileSync(join(t.dir, GLOB), 'utf8')).toBe('literal\n')
    expect((await t.git('ls-files')).split('\n')).not.toContain(ITEM)
  }
})

// A junção está no repositório, mas o que a operação grava não passa por ela: recusar aqui travaria quem a usa.
const untouched: Accepted[] = [
  ...(['changes', 'version'] as const).map((mode) =>
    literalName(`trazer (${mode}) um nome que parece padrão`, (t, sha) => succeeds(t.repo.cherryPickFiles('main', [sha], [GLOB], mode)))
  ),
  literalName('restaurar um nome que parece padrão', (t, sha) => t.repo.restoreFile(sha, GLOB)),
  {
    name: 'merge numa branch sem commit',
    arrange: async (t) => {
      await t.commitLocal({ 'outro.txt': 'o\n' })
      await t.git('checkout', '-q', '--orphan', 'novo')
      await t.git('rm', '-q', '-r', '-f', '.')
    },
    run: async (t) => {
      await succeeds(t.repo.merge('x'))
      expect(readFileSync(join(t.dir, 'outro.txt'), 'utf8')).toBe('o\n')
    }
  },
  ...(['soft', 'mixed'] as const).map((mode) => ({
    // Sem `hard` o `reset` não escreve na pasta de trabalho.
    name: `reset ${mode} para um commit com o arquivo`,
    run: async (t: Remote) => {
      await t.repo.resetTo(await t.rev('x'), mode)
      expect(await t.rev('HEAD')).toBe(await t.rev('x'))
    }
  })),
  {
    name: 'createBranch sem checkout',
    run: async (t) => {
      await t.repo.createBranch('nova', await t.rev('x'))
      expect(await t.rev('nova')).toBe(await t.rev('x'))
      expect(await t.current()).toBe('main')
    }
  },
  ...[undefined, 'main'].map((start) => ({
    name: `createBranch com checkout no HEAD atual (${start ?? 'sem ponto de partida'})`,
    run: async (t: Remote) => {
      await t.repo.createBranch('nova', start, true)
      expect(await t.current()).toBe('nova')
    }
  })),
  // A local deixou de rastrear a pasta e o remoto não mexeu nela: o merge não a recria. `no` é outro falso do git.
  ...['false', 'no'].map((rebase) => ({
    name: `pull com merge (pull.rebase ${rebase}) depois de a local deixar de rastrear a pasta`,
    arrange: async (t: Remote) => {
      await t.commit('pasta', { [ITEM]: 'base\n' })
      await t.git('push', '-q', 'origin', 'main')
      await t.serverGit('fetch', '-q', 'origin')
      await t.serverGit('checkout', '-q', 'main')
      await t.serverGit('merge', '-q', '--ff-only', 'origin/main')
      await t.publish({ 'outro.txt': 'o\n' }, [], 'main')
      await t.git('rm', '-q', '-r', 'cache')
      await t.git('commit', '-q', '-m', 'deixa de rastrear')
      await t.git('config', 'pull.rebase', rebase)
    },
    run: async (t: Remote) => {
      await succeeds(t.repo.pull())
      expect(readFileSync(join(t.dir, 'outro.txt'), 'utf8')).toBe('o\n')
    }
  })),
  {
    name: 'cherry-pick que não passa pela junção',
    arrange: (t) => t.commitLocal({ 'outro.txt': 'o\n' }),
    run: async (t) => {
      await succeeds(t.repo.cherryPickCommits('main', [await t.rev('x')]))
      expect(readFileSync(join(t.dir, 'outro.txt'), 'utf8')).toBe('o\n')
    }
  },
  {
    name: 'revert que não passa pela junção',
    arrange: (t) => t.commit('outro', { 'outro.txt': 'o\n' }),
    run: async (t) => {
      await succeeds(t.repo.revertCommit(await t.rev('main')))
      expect(existsSync(join(t.dir, 'outro.txt'))).toBe(false)
    }
  },
  {
    name: 'rebase que não passa pela junção',
    arrange: async (t) => {
      await t.commitLocal({ 'outro.txt': 'o\n' })
      await t.commit('só na main', { 'main.txt': 'm\n' })
    },
    run: async (t) => {
      await succeeds(t.repo.rebase('main', 'x'))
      expect(readFileSync(join(t.dir, 'outro.txt'), 'utf8')).toBe('o\n')
    }
  },
  {
    name: 'stash apply que não passa pela junção',
    arrange: async (t) => {
      t.write('outro.txt', 'o\n')
      await t.git('stash', 'push', '-q', '-u')
    },
    run: async (t) => {
      await succeeds(t.repo.stashApply(0))
      expect(readFileSync(join(t.dir, 'outro.txt'), 'utf8')).toBe('o\n')
    }
  },
  {
    name: 'pull que não passa pela junção',
    arrange: async (t) => {
      await t.publish({ 'outro.txt': 'o\n' })
      await t.git('checkout', '-q', 'x')
      await t.git('config', 'pull.rebase', 'false')
    },
    run: async (t) => {
      await succeeds(t.repo.pull())
      expect(readFileSync(join(t.dir, 'outro.txt'), 'utf8')).toBe('o\n')
    }
  },
  {
    name: 'reset hard que não passa pela junção',
    arrange: (t) => t.commitLocal({ 'outro.txt': 'o\n' }),
    run: async (t) => {
      await t.repo.resetTo(await t.rev('x'), 'hard')
      expect(readFileSync(join(t.dir, 'outro.txt'), 'utf8')).toBe('o\n')
    }
  }
]

describe('junção que o que muda não atravessa: as outras operações seguem', () => {
  for (const { name, arrange, run } of untouched) {
    it(`não vira recusa: ${name}`, async (ctx) => {
      const { t, outside } = await withJunction(ctx, {
        content: 'meu\n',
        arrange: arrange ?? ((t) => t.commitLocal({ [ITEM]: 'da x\n' }))
      })

      await run(t)

      expect(workingFiles(outside)).toEqual({ 'item.txt': 'meu\n' })
      expect(lstatSync(join(t.dir, 'cache')).isSymbolicLink()).toBe(true)
    })
  }
})

describe('junção no lugar de uma pasta rastreada: as outras operações seguem no Windows', () => {
  /** A pasta rastreada `d` sai do disco e entra uma junção para uma pasta de fora que já tem o mesmo um.txt. */
  function swapForLink(ctx: TestContext, t: Remote) {
    const outside = tempDir()
    writeFileSync(join(outside, 'um.txt'), '1\n')
    rmSync(join(t.dir, 'd'), { recursive: true })
    linkOrSkip(ctx, outside, join(t.dir, 'd'), 'junction')
    return outside
  }

  /** A `main` e a `x` têm `d/um.txt`; só a `x` local tem também `d/dois.txt`. */
  async function trackedInX(t: Remote) {
    await t.commit('pasta', { 'd/um.txt': '1\n' })
    await t.git('branch', '-q', '-f', 'x', 'main')
    await t.commitLocal({ 'd/dois.txt': '2\n' })
  }

  const accepted: { name: string; arrange: (t: Remote) => Promise<unknown>; run: (t: Remote) => Promise<unknown> }[] = [
    {
      name: 'cherry-pick',
      arrange: trackedInX,
      run: async (t) => succeeds(t.repo.cherryPickCommits('main', [await t.rev('x')]))
    },
    {
      name: 'pull em avanço rápido',
      arrange: async (t) => {
        await t.publish({ 'd/um.txt': '1\n' })
        await t.git('checkout', '-q', 'x')
        await t.git('config', 'pull.rebase', 'false')
        await t.git('pull', '-q')
        await t.publish({ 'd/dois.txt': '2\n' })
      },
      run: (t) => succeeds(t.repo.pull())
    },
    { name: 'restaurar o arquivo', arrange: trackedInX, run: async (t) => t.repo.restoreFile(await t.rev('x'), 'd/dois.txt') }
  ]

  for (const { name, arrange, run } of accepted) {
    it(`junção no lugar de uma pasta rastreada não vira recusa: ${name}`, async (ctx) => {
      const t = await withRemote()
      await arrange(t)
      const outside = swapForLink(ctx, t)

      if (process.platform === 'win32') {
        await run(t)
        // Sem exigir onde: o git pode gravar através da junção ou refazer a pasta.
        expect(readFileSync(join(t.dir, 'd', 'dois.txt'), 'utf8')).toBe('2\n')
      } else {
        // Aqui o link é um arquivo no lugar da pasta: o git recusa ou o troca, e nada novo aparece do lado de fora.
        await run(t).catch(() => undefined)
        expect(existsSync(join(outside, 'dois.txt'))).toBe(false)
      }
    })
  }
})

// A configuração vem do repositório, que é hostil: um `diff` que morre por causa dela não pode virar passagem livre.
describe('junção no caminho de um arquivo novo: conferência que falha por configuração inválida', () => {
  const operations: { name: string; run: (t: Remote, sha: string) => Promise<unknown> }[] = [
    { name: 'checkout', run: (t) => t.repo.checkout('x') },
    { name: 'createBranch', run: (t, sha) => t.repo.createBranch('nova', sha, true) },
    { name: 'reset hard', run: (t, sha) => t.repo.resetTo(sha, 'hard') },
    { name: 'merge', run: (t) => t.repo.merge('x') },
    { name: 'rebase', run: (t) => t.repo.rebase('main', 'x') }
  ]

  for (const { name, run } of operations) {
    it(`${name}: nada é gravado do lado de fora`, async (ctx) => {
      const { t, outside } = await withJunction(ctx)
      const sha = await t.rev('x')
      const head = await t.rev('HEAD')
      await t.git('config', 'diff.orderFile', 'nao-existe')

      const failed = await run(t, sha).then(
        () => false,
        () => true
      )

      expect(workingFiles(outside)).toEqual({})
      if (process.platform !== 'win32') return
      expect(failed).toBe(true)
      expect(await t.rev('HEAD')).toBe(head)
      expect(lstatSync(join(t.dir, 'cache')).isSymbolicLink()).toBe(true)
    })
  }
})

// Por patches (`rebase.backend=apply`) o git grava através do link em todo sistema: o app pede sempre o modo padrão (#318).
describe('rebase com `rebase.backend=apply` na configuração', () => {
  it('rebase não grava através do link', async (ctx) => {
    const { t, outside } = await withJunction(ctx)
    await t.commit('na main', { 'main.txt': 'm\n' })
    await t.git('config', 'rebase.backend', 'apply')
    await t.repo.rebase('x', 'main').catch(() => undefined)
    expect(workingFiles(outside)).toEqual({})
  })

  it('pull com rebase não grava através do link', async (ctx) => {
    const { t, outside } = await withJunction(ctx, {
      arrange: async (t) => {
        // O `cache` nasce e morre nos commits locais, e o rebase para num conflito entre os dois: o que ele gravou fica.
        await t.publish({ 'a.txt': 'do servidor\n' })
        await t.git('checkout', '-q', 'x')
        await t.commit('cria', { [ITEM]: 'da x\n' })
        await t.commit('conflita', { 'a.txt': 'da x\n' })
        await t.git('rm', '-q', '-r', 'cache')
        await t.git('commit', '-q', '-m', 'apaga')
        await t.git('config', 'rebase.backend', 'apply')
        await t.git('config', 'pull.rebase', 'true')
      }
    })
    await t.repo.pull().catch(() => undefined)
    expect(workingFiles(outside)).toEqual({})
  })
})

describe('marcar um conflito como resolvido', () => {
  it('uma falha do `add` sobe, mesmo que o nome do arquivo imite a mensagem de lado ausente', async () => {
    const t = await withRemote()
    const file = 'does not have our version.txt'
    await t.commitLocal({ [file]: 'da x\n' })
    await t.commit('na main', { [file]: 'da main\n' })
    await t.git('merge', '-q', 'x').catch(() => undefined)
    // UTF-16 sem a marca de ordem de bytes: o git recusa o `add` e cita o nome do arquivo.
    t.write('.gitattributes', '*.txt working-tree-encoding=UTF-16\n')
    t.write(file, 'resolvido\n')

    await expect(t.repo.resolveConflict(file, 'resolved')).rejects.toThrow()
    expect(workingFiles(t.dir)[file]).toBe('resolvido\n')
  })
})
