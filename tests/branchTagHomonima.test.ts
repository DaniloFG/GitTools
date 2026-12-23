// Branch e tag de mesmo nome (#294): o nome da branch é `x`, a revisão sem ambiguidade vai em `rev`, e cada ação
// tem de atingir a branch, sem mover a tag. A revisão é obtida como a tela faz (`revsOf` sobre `branches()`).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { onGitCommand, runGit } from '../src/core/exec'
import { revsOf } from '../src/renderer/src/branchRev'
import { planCheckout } from '../src/renderer/src/checkoutPlan'
import { scopeLogOptions } from '../src/renderer/src/historyScope'
import { groupRefs } from '../src/renderer/src/refBadges'
import { createRepo } from './helpers'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

/**
 * `main`: base → "na main". Tag `x`: um commit adiante da main ("na tag", fora de qualquer branch). Branch `x`: base →
 * "na branch". Os três pontos são distintos, e quem atingir a tag no lugar da branch aparece no histórico.
 */
async function withHomonym() {
  const t = await createRepo()
  const base = await t.commit('base', { 'base.txt': 'base\n' })
  const mainSha = await t.commit('na main', { 'main.txt': 'main\n' })
  await t.git('checkout', '-q', '--detach')
  const tagSha = await t.commit('na tag', { 'tag.txt': 'tag\n' })
  await t.git('tag', 'x')
  await t.git('checkout', '-q', '-b', 'x', base)
  const branchSha = await t.commit('na branch', { 'branch.txt': 'branch\n' })
  await t.git('checkout', '-q', 'main')

  const sha = async (ref: string) => (await t.git('rev-parse', '--verify', `${ref}^{commit}`)).trim()
  const headRef = async () => (await runGit(t.dir, ['symbolic-ref', '-q', 'HEAD'], { okExitCodes: [0, 1] })).stdout.trim()
  /** Assuntos dos commits alcançáveis por uma ref completa. */
  const history = async (ref: string) => (await t.git('log', '--format=%s', ref, '--')).trim().split('\n')
  const branch = async (fullRef = 'refs/heads/x') => {
    const found = (await t.repo.branches()).find((b) => b.fullRef === fullRef)
    expect(found, fullRef).toBeDefined()
    return found!
  }
  const revOf = async (name: string) => revsOf(await t.repo.branches())(name)
  /** O nome que a tela mostra e manda nas ações que recebem nome. */
  const x = async () => (await branch()).name
  const tagUntouched = async () => expect(await sha('refs/tags/x')).toBe(tagSha)
  return { ...t, base, mainSha, tagSha, branchSha, sha, headRef, history, branch, revOf, x, tagUntouched }
}

/** O mesmo, com o remoto `origin` (bare). */
async function withHomonymAndRemote() {
  const t = await withHomonym()
  const bare = mkdtempSync(join(tmpdir(), 'gittools-homonima-'))
  dirs.push(bare)
  await runGit(bare, ['init', '-q', '--bare', '-b', 'main'])
  await t.repo.addRemote('origin', bare)
  await t.git('push', '-q', 'origin', 'refs/heads/main')
  const remoteRefs = async () =>
    Object.fromEntries(
      (await runGit(bare, ['for-each-ref', '--format=%(refname) %(objectname)'])).stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' ') as [string, string])
    )
  /** Commit novo na branch `x`, sem ficar nela. */
  const advance = async (message: string) => {
    await t.git('checkout', '-q', 'refs/heads/x', '--detach')
    await t.git('checkout', '-q', 'x', '--')
    const next = await t.commit(message, { [`${message}.txt`]: 'n\n' })
    await t.git('checkout', '-q', 'main')
    return next
  }
  return { ...t, bare, remoteRefs, advance }
}

describe('leitura com branch e tag de mesmo nome', () => {
  it('branches() e refs() dão o nome da branch e a revisão em `rev`; sem homônima, sem `rev`', async () => {
    const t = await withHomonym()
    for (const branches of [await t.repo.branches(), (await t.repo.refs()).branches]) {
      const x = branches.find((b) => b.fullRef === 'refs/heads/x')!
      expect(x).toMatchObject({ name: 'x', rev: 'heads/x', sha: t.branchSha })
      expect(branches.find((b) => b.name === 'main')).not.toHaveProperty('rev')
    }
    expect((await t.repo.refs()).tags).toEqual([{ name: 'x', rev: 'tags/x', sha: t.tagSha }])

    await t.repo.checkout(await t.x())
    expect((await t.branch()).current).toBe(true)
    expect((await t.repo.status()).branch).toBe('x')
    expect((await t.repo.log({ all: true })).find((c) => c.sha === t.branchSha)?.refs).toContain('HEAD -> x')
  })

  it('com core.warnAmbiguousRefs=false na configuração, branches, refs e tags saem iguais', async () => {
    const t = await withHomonym()
    const read = async () => ({ branches: await t.repo.branches(), refs: await t.repo.refs(), tags: await t.repo.tags() })
    const before = await read()
    await t.git('config', 'core.warnAmbiguousRefs', 'false')
    const started: string[] = []
    const stop = onGitCommand((entry) => {
      if (entry.exitCode === undefined) started.push(entry.args[0])
    })
    try {
      expect(await read()).toEqual(before)
    } finally {
      stop()
    }
    // O Git Log classifica leitura e escrita pelo primeiro argumento: as opções globais ficam fora dele.
    expect(started).toEqual(['for-each-ref', 'for-each-ref', 'for-each-ref'])
  })

  it('o upstream é o nome da branch acompanhada, também quando ela é local ou sumiu', async () => {
    const t = await withHomonymAndRemote()
    await t.git('push', '-q', '-u', 'origin', 'refs/heads/x')
    expect((await t.branch()).upstream).toBe('origin/x')
    await t.git('branch', 'y', 'main')
    await t.git('config', 'branch.y.remote', '.')
    await t.git('config', 'branch.y.merge', 'refs/heads/x')
    expect((await t.branch('refs/heads/y')).upstream).toBe('x')
    await t.git('update-ref', '-d', 'refs/remotes/origin/x')
    expect((await t.branch()).upstream).toBe('origin/x')
  })
})

describe('ações sobre a branch que tem uma tag de mesmo nome', () => {
  it('checkout deixa o HEAD na branch, não destacado', async () => {
    const t = await withHomonym()
    await t.repo.checkout(await t.x())
    expect(await t.headRef()).toBe('refs/heads/x')
    expect(await t.sha('HEAD')).toBe(t.branchSha)
    await t.tagUntouched()
  })

  it('merge de x na atual traz a branch', async () => {
    const t = await withHomonym()
    expect((await t.repo.merge(await t.revOf('x'))).ok).toBe(true)
    expect(await t.history('refs/heads/main')).toContain('na branch')
    expect(await t.history('refs/heads/main')).not.toContain('na tag')
    await t.tagUntouched()
  })

  it('merge em x (destino) fica na branch', async () => {
    const t = await withHomonym()
    expect((await t.repo.merge('main', await t.x())).ok).toBe(true)
    expect(await t.headRef()).toBe('refs/heads/x')
    expect(await t.history('refs/heads/x')).toEqual(expect.arrayContaining(['na branch', 'na main']))
    await t.tagUntouched()
  })

  it('rebase de x sobre outra move a branch', async () => {
    const t = await withHomonym()
    expect((await t.repo.rebase(await t.x(), 'main')).ok).toBe(true)
    expect(await t.headRef()).toBe('refs/heads/x')
    expect(await t.history('refs/heads/x')).toEqual(['na branch', 'na main', 'base'])
    await t.tagUntouched()
  })

  it('rebase de outra sobre x usa a branch como base', async () => {
    const t = await withHomonym()
    expect((await t.repo.rebase('main', await t.revOf('x'))).ok).toBe(true)
    expect(await t.history('refs/heads/main')).toEqual(['na main', 'na branch', 'base'])
    await t.tagUntouched()
  })

  it('apaga a branch e deixa a tag', async () => {
    const t = await withHomonym()
    await t.repo.deleteBranch(await t.x(), true)
    expect((await t.repo.branches()).map((b) => b.fullRef)).toEqual(['refs/heads/main'])
    await t.tagUntouched()
  })

  it('renomeia a branch', async () => {
    const t = await withHomonym()
    await t.repo.renameBranch(await t.x(), 'z')
    expect(await t.sha('refs/heads/z')).toBe(t.branchSha)
    await t.tagUntouched()
  })

  it('compara a branch, não a tag', async () => {
    const t = await withHomonym()
    const result = await t.repo.compare(await t.revOf('x'), await t.revOf('main'), true)
    expect(result.onlyFrom.map((c) => c.subject)).toEqual(['na branch'])
    expect(result.onlyTo.map((c) => c.subject)).toEqual(['na main'])
    expect(result.files.map((f) => f.path)).toEqual(['main.txt'])
  })

  it('o log do escopo lista a história da branch', async () => {
    const t = await withHomonym()
    const revs = revsOf(await t.repo.branches())
    const subjects = async (scope: Parameters<typeof scopeLogOptions>[0]) =>
      (await t.repo.log(scopeLogOptions(scope, revs))).map((c) => c.subject).sort()
    expect(await subjects({ kind: 'ref', ref: 'x' })).toEqual(['base', 'na branch'])
    expect(await subjects({ kind: 'refs', refs: ['x', 'main'] })).toEqual(['base', 'na branch', 'na main'])
  })

  it('branchCommits e cherryPickBranch de x para outra trazem os commits da branch', async () => {
    const t = await withHomonym()
    const source = await t.revOf('x')
    expect((await t.repo.branchCommits(source, 'main')).map((c) => c.subject)).toEqual(['na branch'])
    expect((await t.repo.cherryPickBranch(source, 'main')).ok).toBe(true)
    expect(await t.history('refs/heads/main')).toEqual(['na branch', 'na main', 'base'])
    await t.tagUntouched()
  })

  it('cherryPickBranch de outra para x compara com a branch', async () => {
    const t = await withHomonym()
    expect((await t.repo.cherryPickBranch('main', await t.x())).ok).toBe(true)
    expect(await t.headRef()).toBe('refs/heads/x')
    expect(await t.history('refs/heads/x')).toEqual(['na main', 'na branch', 'base'])
    await t.tagUntouched()
  })

  it('cherryPickCommits com alvo x aplica na branch', async () => {
    const t = await withHomonym()
    expect((await t.repo.cherryPickCommits(await t.x(), [t.mainSha])).ok).toBe(true)
    expect(await t.headRef()).toBe('refs/heads/x')
    expect(await t.history('refs/heads/x')).toEqual(['na main', 'na branch', 'base'])
    await t.tagUntouched()
  })

  it('cria branch e tag a partir de x no commit da branch', async () => {
    const t = await withHomonym()
    await t.repo.createBranch('nova', await t.revOf('x'))
    await t.repo.createBranch('outra', await t.revOf('x'), true)
    await t.repo.createTag('v1', await t.revOf('x'))
    for (const ref of ['refs/heads/nova', 'refs/heads/outra', 'refs/tags/v1']) expect(await t.sha(ref)).toBe(t.branchSha)
    await t.tagUntouched()
  })
})

describe('push e apagar no remoto com tag homônima', () => {
  /** `withTag`: o remoto já tem também a tag `x`. */
  async function setup(withTag: boolean) {
    const t = await withHomonymAndRemote()
    if (withTag) await t.git('push', '-q', 'origin', 'refs/tags/x')
    const expectPushed = async (tip: string) => {
      const refs = await t.remoteRefs()
      expect(refs['refs/heads/x']).toBe(tip)
      expect(refs['refs/tags/x']).toBe(withTag ? t.tagSha : undefined)
    }
    return { ...t, expectPushed }
  }

  for (const withTag of [false, true]) {
    const where = withTag ? 'com a tag no remoto' : 'sem a tag no remoto'

    it(`envia outra branch: primeira vez, pelo upstream e com force (${where})`, async () => {
      const t = await setup(withTag)
      await t.repo.push(undefined, { branch: await t.x() })
      await t.expectPushed(t.branchSha)
      expect((await t.branch()).upstream).toBe('origin/x')

      const next = await t.advance('mais')
      await t.repo.push(undefined, { branch: await t.x() })
      await t.expectPushed(next)

      await t.git('checkout', '-q', 'x', '--')
      await t.git('reset', '-q', '--hard', t.branchSha)
      const rewritten = await t.commit('outro rumo', { 'rumo.txt': 'r\n' })
      await t.git('checkout', '-q', 'main')
      await t.repo.push(undefined, { branch: await t.x(), force: 'lease' })
      await t.expectPushed(rewritten)
    })

    it(`envia outra branch com o remoto escolhido (${where})`, async () => {
      const t = await setup(withTag)
      await t.repo.push('origin', { branch: await t.x() })
      await t.expectPushed(t.branchSha)
    })

    it(`envia a atual: primeira vez, pelo upstream e com force (${where})`, async () => {
      const t = await setup(withTag)
      await t.repo.checkout(await t.x())
      await t.repo.push()
      await t.expectPushed(t.branchSha)

      const next = await t.commit('mais', { 'mais.txt': 'm\n' })
      await t.repo.push()
      await t.expectPushed(next)

      await t.git('reset', '-q', '--hard', t.branchSha)
      const rewritten = await t.commit('outro rumo', { 'rumo.txt': 'r\n' })
      await t.repo.push(undefined, { force: 'force' })
      await t.expectPushed(rewritten)
    })

    it(`envia a atual com o remoto escolhido (${where})`, async () => {
      const t = await setup(withTag)
      await t.repo.checkout(await t.x())
      await t.repo.push('origin')
      await t.expectPushed(t.branchSha)
    })
  }

  it('apaga a branch no remoto e deixa a tag de lá', async () => {
    const t = await setup(true)
    await t.git('push', '-q', 'origin', 'refs/heads/x')
    await t.repo.deleteRemoteBranch('origin', 'x')
    const refs = await t.remoteRefs()
    expect(refs['refs/heads/x']).toBeUndefined()
    expect(refs['refs/tags/x']).toBe(t.tagSha)
  })

  it('se a branch já não existe no remoto, avisa e não apaga a tag de mesmo nome', async () => {
    const t = await setup(true)
    await expect(t.repo.deleteRemoteBranch('origin', 'x')).rejects.toThrow()
    expect((await t.remoteRefs())['refs/tags/x']).toBe(t.tagSha)
  })
})

describe('tag de mesmo nome de uma remota', () => {
  /** `origin/x` no commit da branch `x`, e a tag `origin/x` no commit da tag `x`. */
  async function setup() {
    const t = await withHomonymAndRemote()
    await t.git('push', '-q', '-u', 'origin', 'refs/heads/x')
    await t.git('tag', 'origin/x', t.tagSha)
    return t
  }

  it('o nome é o da remota, o upstream casa com ele e a etiqueta agrupa', async () => {
    const t = await setup()
    expect(await t.branch('refs/remotes/origin/x')).toMatchObject({ name: 'origin/x', rev: 'remotes/origin/x', remote: 'origin' })
    expect((await t.branch()).upstream).toBe('origin/x')
    const branches = await t.repo.branches()
    const refs = (await t.repo.log({ all: true })).find((c) => c.sha === t.branchSha)!.refs
    const items = groupRefs(refs, new Map(branches.map((b) => [b.name, b] as const)))
    expect(items.find((i) => i.remotes)).toEqual({ ref: 'x', remotes: [{ name: 'origin/x', label: 'origin' }] })
    expect(planCheckout(branches, 'origin/x')).toEqual({ kind: 'checkout', target: 'x' })
  })

  it('checkout da remota sem local cria a local a partir da remota', async () => {
    const t = await setup()
    await t.git('branch', '-q', '-D', 'x')
    await t.repo.checkout((await t.branch('refs/remotes/origin/x')).name)
    expect(await t.headRef()).toBe('refs/heads/x')
    expect(await t.sha('HEAD')).toBe(t.branchSha)
    expect((await t.branch()).upstream).toBe('origin/x')
  })

  it('checkoutAndUpdate, merge e branch nova usam a remota', async () => {
    const t = await setup()
    const next = await t.advance('mais')
    await t.git('push', '-q', 'origin', 'refs/heads/x')
    await t.git('checkout', '-q', 'x', '--')
    await t.git('reset', '-q', '--hard', t.branchSha)
    await t.git('checkout', '-q', 'main')

    expect((await t.repo.checkoutAndUpdate('origin/x', 'ff')).ok).toBe(true)
    expect(await t.headRef()).toBe('refs/heads/x')
    expect(await t.sha('HEAD')).toBe(next)

    await t.repo.createBranch('copia', await t.revOf('origin/x'))
    expect(await t.sha('refs/heads/copia')).toBe(next)
    expect((await t.branch('refs/heads/copia')).upstream).toBe('origin/x')

    await t.repo.checkout('main')
    expect((await t.repo.merge(await t.revOf('origin/x'))).ok).toBe(true)
    expect(await t.history('refs/heads/main')).not.toContain('na tag')
  })
})

describe('local `origin/x` e remota `origin/x`', () => {
  it('as duas mantêm o nome curto do git, sem `rev`, e as ações alcançam a local', async () => {
    const t = await withHomonymAndRemote()
    await t.git('push', '-q', 'origin', 'refs/heads/main:refs/heads/x')
    await t.git('branch', '--no-track', 'origin/x', t.branchSha)
    await t.git('branch', 'segue', t.mainSha)
    await t.git('config', 'branch.segue.remote', 'origin')
    await t.git('config', 'branch.segue.merge', 'refs/heads/x')

    const local = await t.branch('refs/heads/origin/x')
    const remote = await t.branch('refs/remotes/origin/x')
    expect([local.name, remote.name]).toEqual(['heads/origin/x', 'remotes/origin/x'])
    expect(local).not.toHaveProperty('rev')
    expect(remote).not.toHaveProperty('rev')
    expect((await t.branch('refs/heads/segue')).upstream).toBe('remotes/origin/x')

    await t.repo.push(undefined, { branch: local.name })
    expect((await t.remoteRefs())['refs/heads/origin/x']).toBe(t.branchSha)
    // O nome que a interface passa a apagar e renomear sai do `fullRef`.
    await t.repo.deleteBranch(local.fullRef.slice('refs/heads/'.length), true)
    expect((await t.repo.branches()).map((b) => b.fullRef)).not.toContain('refs/heads/origin/x')
  })
})

describe('tag com o nome de uma branch: nome próprio e revisão em `rev` (#300)', () => {
  it('tags() e refs() dão o nome da tag e `rev`; sem homônima, sem `rev`; a ordem é a mesma nas duas', async () => {
    const t = await withHomonym()
    await t.git('tag', '-a', 'v1', '-m', 'anotada', t.mainSha)
    const tags = await t.repo.tags()
    expect(tags).toEqual(expect.arrayContaining([{ name: 'x', rev: 'tags/x', sha: t.tagSha }]))
    expect(tags.find((tag) => tag.name === 'v1')).toEqual({ name: 'v1', sha: t.mainSha })
    expect(tags.find((tag) => tag.name === 'v1')).not.toHaveProperty('rev')
    expect((await t.repo.refs()).tags).toEqual(tags)

    // Anotada e homônima: o sha continua o do commit, não o do objeto da tag.
    await t.git('tag', '-f', '-a', 'x', '-m', 'anotada', t.tagSha)
    for (const list of [await t.repo.tags(), (await t.repo.refs()).tags])
      expect(list.find((tag) => tag.name === 'x')).toEqual({ name: 'x', rev: 'tags/x', sha: t.tagSha })
  })

  it('com core.warnAmbiguousRefs=false, a tag continua com `rev`', async () => {
    const t = await withHomonym()
    await t.git('config', 'core.warnAmbiguousRefs', 'false')
    const expected = [{ name: 'x', rev: 'tags/x', sha: t.tagSha }]
    expect(await t.repo.tags()).toEqual(expected)
    expect((await t.repo.refs()).tags).toEqual(expected)
  })

  it('apaga a tag e deixa a branch', async () => {
    const t = await withHomonym()
    const [tag] = await t.repo.tags()
    await t.repo.deleteTag(tag.name)
    expect(await t.repo.tags()).toEqual([])
    expect(await t.sha('refs/heads/x')).toBe(t.branchSha)
  })

  it('checkout da revisão destaca o HEAD no commit da tag', async () => {
    const t = await withHomonym()
    const [tag] = await t.repo.tags()
    const plan = planCheckout(await t.repo.branches(), tag.rev ?? tag.name)
    expect(plan).toEqual({ kind: 'checkout', target: 'tags/x' })
    await t.repo.checkout(tag.rev ?? tag.name)
    expect(await t.headRef()).toBe('')
    expect(await t.sha('HEAD')).toBe(t.tagSha)
  })

  it('cria branch e compara a partir da revisão, atingindo a tag', async () => {
    const t = await withHomonym()
    const [tag] = await t.repo.tags()
    const rev = await t.revOf(tag.rev ?? tag.name)
    await t.repo.createBranch('nova', rev)
    expect(await t.sha('refs/heads/nova')).toBe(t.tagSha)
    await t.repo.createBranch('outra', rev, true)
    expect(await t.sha('refs/heads/outra')).toBe(t.tagSha)

    const result = await t.repo.compare(rev, await t.revOf('main'), true)
    expect(result.onlyFrom.map((c) => c.subject)).toEqual(['na tag'])
    expect(result.onlyTo).toEqual([])
    await t.tagUntouched()
  })

  it('tag `origin/x` homônima da remota: nome próprio, ações na tag e apagar deixa a remota', async () => {
    const t = await withHomonymAndRemote()
    await t.git('push', '-q', '-u', 'origin', 'refs/heads/x')
    await t.git('tag', 'origin/x', t.tagSha)
    const tag = (await t.repo.tags()).find((item) => item.name === 'origin/x')
    expect(tag).toEqual({ name: 'origin/x', rev: 'tags/origin/x', sha: t.tagSha })
    expect((await t.repo.refs()).tags).toEqual(await t.repo.tags())

    await t.repo.checkout(tag!.rev!)
    expect(await t.headRef()).toBe('')
    expect(await t.sha('HEAD')).toBe(t.tagSha)

    await t.repo.deleteTag(tag!.name)
    expect((await t.repo.tags()).map((item) => item.name)).toEqual(['x'])
    expect(await t.sha('refs/remotes/origin/x')).toBe(t.branchSha)
  })
})
