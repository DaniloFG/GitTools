import { describe, expect, it } from 'vitest'
import { planCheckout, planFromCounts } from '../src/renderer/src/checkoutPlan'
import type { BranchInfo } from '../src/shared/types'

function local(name: string, sha: string, extra: Partial<BranchInfo> = {}): BranchInfo {
  return { name, fullRef: `refs/heads/${name}`, remote: null, sha, upstream: null, ahead: 0, behind: 0, current: false, date: 0, subject: '', ...extra }
}

function remote(name: string, sha: string): BranchInfo {
  return { ...local(name, sha), fullRef: `refs/remotes/${name}`, remote: name.split('/')[0] }
}

/** Local `x` acompanhando `origin/x`, com commits diferentes e as contagens dadas. */
const tracking = (ahead: number, behind: number, current = false) => [
  local('x', 'b', { upstream: 'origin/x', ahead, behind, current }),
  remote('origin/x', 'a')
]

describe('planCheckout', () => {
  it('ref que não é branch remota (local, sha, tag) vai direto', () => {
    const branches = [local('main', 'a', { current: true }), remote('origin/main', 'a')]
    for (const ref of ['main', 'a'.repeat(40), 'v1.0.0', 'origin/nao-existe']) {
      expect(planCheckout(branches, ref)).toEqual({ kind: 'checkout', target: ref })
    }
  })

  it('local com o mesmo nome de uma remota ("origin/x") é checkout direto dela', () => {
    const ambigua = { ...remote('origin/x', 'a'), name: 'remotes/origin/x' }
    const branches = [local('origin/x', 'b'), local('x', 'c'), ambigua]
    expect(planCheckout(branches, 'origin/x')).toEqual({ kind: 'checkout', target: 'origin/x' })
    expect(planCheckout(branches, 'remotes/origin/x')).toEqual({ kind: 'checkout', target: 'remotes/origin/x' })
  })

  it('remota sem local: checkout da remota, que cria a local', () => {
    const branches = [local('main', 'a'), remote('origin/x', 'b')]
    expect(planCheckout(branches, 'origin/x')).toEqual({ kind: 'checkout', target: 'origin/x' })
  })

  it('local no mesmo commit: troca para ela sem perguntar', () => {
    expect(planCheckout([local('x', 'a'), remote('origin/x', 'a')], 'origin/x')).toEqual({ kind: 'checkout', target: 'x' })
  })

  it('local à frente: troca e avisa, atual ou não', () => {
    for (const current of [false, true]) {
      expect(planCheckout(tracking(2, 0, current), 'origin/x')).toEqual({ kind: 'ahead', local: 'x', ahead: 2 })
    }
  })

  it('local atrás: pergunta, com avanço rápido', () => {
    expect(planCheckout(tracking(0, 3), 'origin/x')).toEqual({ kind: 'ask', local: 'x', current: false, mode: 'ff', ahead: 0, behind: 3 })
  })

  it('local divergente: pergunta, com merge', () => {
    expect(planCheckout(tracking(1, 3), 'origin/x')).toEqual({ kind: 'ask', local: 'x', current: false, mode: 'merge', ahead: 1, behind: 3 })
  })

  it('branch atual atrás ou divergente: a pergunta sabe que ela é a atual', () => {
    expect(planCheckout(tracking(0, 1, true), 'origin/x')).toMatchObject({ kind: 'ask', current: true, mode: 'ff' })
    expect(planCheckout(tracking(1, 1, true), 'origin/x')).toMatchObject({ kind: 'ask', current: true, mode: 'merge' })
  })

  it('nome com barra: a local é o nome inteiro depois do remoto', () => {
    const branches = [local('feature/y', 'a'), local('y', 'b'), remote('origin/feature/y', 'a')]
    expect(planCheckout(branches, 'origin/feature/y')).toEqual({ kind: 'checkout', target: 'feature/y' })
  })

  it('remoto que não é origin, com a local acompanhando outro: é preciso contar contra a remota clicada', () => {
    const branches = [
      local('x', 'b', { upstream: 'origin/x', behind: 9, current: true }),
      remote('origin/x', 'c'),
      remote('upstream/x', 'a')
    ]
    expect(planCheckout(branches, 'upstream/x')).toEqual({
      kind: 'count',
      local: 'x',
      current: true,
      from: 'refs/heads/x',
      to: 'refs/remotes/upstream/x'
    })
  })

  it('local sem upstream também conta', () => {
    expect(planCheckout([local('x', 'b'), remote('origin/x', 'a')], 'origin/x').kind).toBe('count')
  })
})

describe('planFromCounts', () => {
  const pending = { kind: 'count', local: 'x', current: false, from: 'refs/heads/x', to: 'refs/remotes/upstream/x' } as const

  it('transforma as contagens na decisão', () => {
    expect(planFromCounts(pending, { ahead: 0, behind: 0 })).toEqual({ kind: 'checkout', target: 'x' })
    expect(planFromCounts(pending, { ahead: 4, behind: 0 })).toEqual({ kind: 'ahead', local: 'x', ahead: 4 })
    expect(planFromCounts(pending, { ahead: 0, behind: 4 })).toEqual({ kind: 'ask', local: 'x', current: false, mode: 'ff', ahead: 0, behind: 4 })
    expect(planFromCounts(pending, { ahead: 2, behind: 4 })).toEqual({ kind: 'ask', local: 'x', current: false, mode: 'merge', ahead: 2, behind: 4 })
  })
})
