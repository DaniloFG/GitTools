// O que grava na pasta de trabalho no meio de uma operação parada: abortar, continuar e pular recriam arquivos que o
// índice não tem mais, e no Windows o git os gravaria através de uma junção que entrou no lugar da pasta. Aqui também o
// descarte e a resolução por um dos lados. As operações que começam do zero estão em `junctionWrites.test.ts`.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import type { OperationState } from '../src/shared/types'
import { linkOrSkip } from './helpers'
import { expectRefusedOnWindows, tempDir, withJunction, withRemote, workingFiles, type Remote } from './support/junction'

const ITEM = 'cache/item.txt'
const windows = process.platform === 'win32'

/** A operação tem de ter parado com conflito e sem a pasta no disco: é ali que a junção entra. */
async function stoppedAt(t: Remote, kind: OperationState['kind'], start: Promise<unknown>) {
  await start.catch(() => undefined)
  expect((await t.repo.operationState()).kind).toBe(kind)
  expect(existsSync(join(t.dir, 'cache'))).toBe(false)
}

async function resolveA(t: Remote) {
  t.write('a.txt', 'resolvido\n')
  await t.git('add', 'a.txt')
}

/** A `main` tem o arquivo; a `x` o apaga e mexe no `a.txt`, que a `main` também mexeu. */
async function deletedInX(t: Remote) {
  await t.commit('cria', { [ITEM]: 'da main\n' })
  await t.git('checkout', '-q', '-B', 'x')
  await t.git('rm', '-q', '-r', 'cache')
  await t.commit('apaga e mexe', { 'a.txt': 'da x\n' })
  await t.git('checkout', '-q', 'main')
  await t.commit('mexe', { 'a.txt': 'da main\n' })
}

/** Na `x`, um commit que conflita com a `main` e outro que cria o arquivo. */
async function conflictThenItem(t: Remote) {
  await t.commitLocal({ 'a.txt': 'da x\n' })
  await t.commitLocal({ [ITEM]: 'da x\n' })
  await t.commit('mexe', { 'a.txt': 'da main\n' })
}

const rebaseStopped = async (t: Remote) => {
  await conflictThenItem(t)
  await stoppedAt(t, 'rebase', t.repo.rebase('x', 'main'))
}

const picksStopped = async (t: Remote) => {
  await conflictThenItem(t)
  await stoppedAt(t, 'cherry-pick', t.repo.cherryPickCommits('main', [await t.rev('x~1'), await t.rev('x')]))
}

/** Desfaz dois commits: o primeiro conflita, e o segundo, que tinha apagado o arquivo, o recria. */
const revertsStopped = async (t: Remote) => {
  await t.commit('cria', { [ITEM]: 'da main\n' })
  const changed = await t.commit('mexe', { 'a.txt': 'dois\n' })
  await t.git('rm', '-q', '-r', 'cache')
  await t.git('commit', '-q', '-m', 'apaga')
  const deleted = await t.rev('HEAD')
  await t.commit('mexe de novo', { 'a.txt': 'três\n' })
  await stoppedAt(t, 'revert', t.git('revert', '--no-edit', changed, deleted))
}

/** O arquivo, novo no stage, foi guardado pelo autostash; o git o devolve ao abortar e ao concluir. */
const mergeWithAutostash = async (t: Remote) => {
  await conflictThenItem(t)
  t.write(ITEM, 'meu\n')
  await t.git('add', ITEM)
  await stoppedAt(t, 'merge', t.git('merge', '--autostash', '--no-edit', 'x~1'))
}

const rebaseWithAutostash = async (t: Remote) => {
  await t.commitLocal({ 'a.txt': 'da x\n' })
  await t.commit('mexe', { 'a.txt': 'da main\n' })
  await t.git('checkout', '-q', 'x')
  t.write(ITEM, 'meu\n')
  await t.git('add', ITEM)
  await stoppedAt(t, 'rebase', t.git('rebase', '--autostash', 'main'))
}

const resolved = (arrange: (t: Remote) => Promise<unknown>) => async (t: Remote) => {
  await arrange(t)
  await resolveA(t)
}

interface Case {
  name: string
  arrange: (t: Remote) => Promise<unknown>
  run: (t: Remote) => Promise<unknown>
}

const abort = (t: Remote) => t.repo.abortOperation()
const resume = (t: Remote) => t.repo.continueOperation()
const skip = (t: Remote) => t.repo.skipOperation()

const mergeStopped = async (t: Remote) => {
  await deletedInX(t)
  await stoppedAt(t, 'merge', t.repo.merge('x'))
}

const pickStopped = async (t: Remote) => {
  await deletedInX(t)
  await stoppedAt(t, 'cherry-pick', t.repo.cherryPickCommits('main', [await t.rev('x')]))
}

const cases: Case[] = [
  { name: 'abortar o merge que apagou a pasta', arrange: mergeStopped, run: abort },
  { name: 'abortar o cherry-pick que apagou a pasta', arrange: pickStopped, run: abort },
  {
    name: 'abortar o revert que apagou a pasta',
    arrange: async (t) => {
      const added = await t.commit('cria e mexe', { [ITEM]: 'da main\n', 'a.txt': 'dois\n' })
      await t.commit('mexe de novo', { 'a.txt': 'três\n' })
      await stoppedAt(t, 'revert', t.repo.revertCommit(added))
    },
    run: abort
  },
  { name: 'abortar o rebase', arrange: rebaseStopped, run: abort },
  {
    name: 'abortar o rebase feito por patches',
    arrange: async (t) => {
      await conflictThenItem(t)
      await t.git('checkout', '-q', 'x')
      await stoppedAt(t, 'rebase', t.git('rebase', '--apply', 'main'))
    },
    run: abort
  },
  {
    // O primeiro commit da sequência apagou a pasta: o abort volta ao começo dela, e não ao HEAD.
    name: 'abortar a sequência de cherry-pick depois de um commit feito',
    arrange: async (t) => {
      await t.commit('cria', { [ITEM]: 'da main\n' })
      await t.git('checkout', '-q', '-B', 'x')
      await t.git('rm', '-q', '-r', 'cache')
      await t.git('commit', '-q', '-m', 'apaga')
      await t.commit('mexe', { 'a.txt': 'da x\n' })
      await t.git('checkout', '-q', 'main')
      await t.commit('mexe', { 'a.txt': 'da main\n' })
      await stoppedAt(t, 'cherry-pick', t.repo.cherryPickCommits('main', [await t.rev('x~1'), await t.rev('x')]))
    },
    run: abort
  },
  { name: 'abortar o merge com autostash', arrange: mergeWithAutostash, run: abort },
  { name: 'abortar o rebase com autostash', arrange: rebaseWithAutostash, run: abort },
  { name: 'continuar o rebase', arrange: resolved(rebaseStopped), run: resume },
  { name: 'continuar a sequência de cherry-pick', arrange: resolved(picksStopped), run: resume },
  { name: 'continuar a sequência de revert', arrange: resolved(revertsStopped), run: resume },
  { name: 'concluir o merge com autostash', arrange: resolved(mergeWithAutostash), run: resume },
  { name: 'concluir o rebase com autostash', arrange: resolved(rebaseWithAutostash), run: resume },
  { name: 'pular no rebase', arrange: rebaseStopped, run: skip },
  { name: 'pular na sequência de cherry-pick', arrange: picksStopped, run: skip },
  { name: 'pular na sequência de revert', arrange: revertsStopped, run: skip },
  { name: 'pular o cherry-pick que apagou a pasta', arrange: pickStopped, run: skip },
  {
    // O `pull` com duas branches do remoto é um merge de três lados; só a segunda traz o arquivo.
    name: 'pull de duas branches do remoto',
    arrange: async (t) => {
      await t.git('push', '-q', 'origin', 'main:refs/heads/y')
      await t.serverGit('fetch', '-q')
      await t.publish({ 'novo.txt': 'n\n' })
      await t.publish({ [ITEM]: 'do remoto\n' }, [], 'y')
      await t.git('checkout', '-q', 'x')
      await t.git('config', '--add', 'branch.x.merge', 'refs/heads/y')
      await t.git('config', 'pull.rebase', 'false')
    },
    run: (t) => t.repo.pull()
  }
]

describe('junção que entrou no lugar da pasta com a operação parada: recusa no Windows', () => {
  for (const { name, arrange, run } of cases) {
    it(`não grava através da junção: ${name}`, async (ctx) => {
      const { t, outside } = await withJunction(ctx, { arrange })
      const kind = (await t.repo.operationState()).kind

      await expectRefusedOnWindows(() => run(t), t, outside)

      if (!windows) return
      expect((await t.repo.operationState()).kind).toBe(kind)
      // A recusa não prende: sem a junção no caminho, a mesma ação conclui.
      rmSync(join(t.dir, 'cache'))
      await run(t)
      expect(existsSync(join(t.dir, ITEM))).toBe(true)
    })

    // Sem isto o caso de cima passaria também com uma operação que nem chega a gravar o arquivo.
    it(`sem a junção, o arquivo chega ao disco: ${name}`, async () => {
      const t = await withRemote()
      await arrange(t)
      await run(t)
      expect(existsSync(join(t.dir, ITEM))).toBe(true)
    })
  }
})

describe('junção que a operação parada não atravessa: segue', () => {
  const stopped = async (t: Remote) => {
    await t.commitLocal({ 'a.txt': 'da x\n' })
    await t.commit('mexe', { 'a.txt': 'da main\n' })
    await stoppedAt(t, 'merge', t.repo.merge('x'))
  }
  const untouched: Case[] = [
    { name: 'abortar', arrange: stopped, run: abort },
    { name: 'continuar', arrange: resolved(stopped), run: resume },
    // O commit parado já está resolvido, e nada mais falta: concluir não recria o que ele apagou.
    { name: 'concluir o merge que apagou a pasta', arrange: resolved(mergeStopped), run: resume }
  ]
  for (const { name, arrange, run } of untouched) {
    it(name, async (ctx) => {
      const { t, outside } = await withJunction(ctx, { arrange, content: 'meu\n' })
      await run(t)
      expect((await t.repo.operationState()).kind).toBe('none')
      expect(workingFiles(outside)).toEqual({ 'item.txt': 'meu\n' })
    })
  }
})

describe('junção no lugar de uma pasta rastreada: o git do Windows a trata como pasta comum, e nada é recusado', () => {
  /** A pasta `d` sai do disco e entra uma junção para uma pasta de fora com os mesmos arquivos. */
  function swapForLink(ctx: TestContext, t: Remote) {
    const outside = tempDir()
    for (const [name, content] of Object.entries(workingFiles(join(t.dir, 'd')))) writeFileSync(join(outside, name), content)
    rmSync(join(t.dir, 'd'), { recursive: true })
    linkOrSkip(ctx, outside, join(t.dir, 'd'), 'junction')
  }
  const conflicted = async (t: Remote) => {
    await t.commit('pasta', { 'd/um.txt': 'base\n' })
    await t.git('branch', '-q', '-f', 'x', 'main')
    await t.commitLocal({ 'd/um.txt': 'da x\n' })
    await t.commit('mexe', { 'd/um.txt': 'da main\n' })
    await t.repo.merge('x')
  }
  const accepted: (Case & { content: string })[] = [
    { name: 'abortar', arrange: conflicted, run: abort, content: 'da main\n' },
    { name: 'resolver um arquivo por um lado', arrange: conflicted, run: (t) => t.repo.resolveConflict('d/um.txt', 'theirs'), content: 'da x\n' },
    { name: 'resolver em lote por um lado', arrange: conflicted, run: (t) => t.repo.resolveConflicts(['d/um.txt'], 'ours'), content: 'da main\n' },
    {
      name: 'descartar a alteração',
      arrange: async (t) => {
        await t.commit('pasta', { 'd/um.txt': 'base\n' })
        t.write('d/um.txt', 'mexido\n')
      },
      run: (t) => t.repo.discardFiles(['d/um.txt']),
      content: 'base\n'
    }
  ]
  for (const { name, arrange, run, content } of accepted) {
    it(name, async (ctx) => {
      const t = await withRemote()
      await arrange(t)
      swapForLink(ctx, t)
      // Fora do Windows o link é um arquivo no lugar da pasta, e o git decide.
      if (!windows) return void (await run(t).catch(() => undefined))
      await run(t)
      expect(readFileSync(join(t.dir, 'd', 'um.txt'), 'utf8')).toBe(content)
    })
  }
})

describe('descartar um não rastreado que está atrás de uma junção', () => {
  it('não apaga o arquivo de fora', async (ctx) => {
    const { t, outside } = await withJunction(ctx, { content: 'meu\n', arrange: async () => undefined })
    t.exclude('nada')
    const listed = (await t.repo.status()).unstaged.map((f) => f.path)

    await t.repo.discardFiles([ITEM]).catch(() => undefined)

    expect({ listed, outside: workingFiles(outside) }).toMatchObject({ outside: { 'item.txt': 'meu\n' } })
  })
})
