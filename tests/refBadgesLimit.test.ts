import { describe, expect, it } from 'vitest'
import { groupRefs, limitRefs, type RefItem, type RefSegment } from '../src/renderer/src/refBadges'
import type { BranchInfo } from '../src/shared/types'

/** Branch local; `upstream` é o nome curto da remota que ela acompanha (`origin/main`). */
function local(name: string, upstream: string | null = null): BranchInfo {
  return { name, fullRef: `refs/heads/${name}`, remote: null, sha: 'a', upstream, ahead: 0, behind: 0, current: false, date: 0, subject: '' }
}

/** Branch remota `<remoto>/<nome>`; o remoto pode ter barra no nome. */
function remota(remoto: string, nome: string): BranchInfo {
  return { ...local(`${remoto}/${nome}`), fullRef: `refs/remotes/${remoto}/${nome}`, remote: remoto }
}

const mapa = (...branches: BranchInfo[]) => new Map(branches.map((b) => [b.name, b] as const))

/** Mapa vazio: todo nome é desconhecido, então nenhuma ref é local nem remota. */
const sem = new Map<string, BranchInfo>()

/** Etiqueta solta, sem grupo. */
const solta = (ref: string): RefItem => ({ ref })

/** `n` etiquetas soltas: `b0`, `b1`, ... */
const soltas = (n: number): RefItem[] => Array.from({ length: n }, (_, i) => solta(`b${i}`))

/** `n` segmentos remotos de `origin`: `origin/b0`, `origin/b1`, ... */
const segmentos = (n: number): RefSegment[] => Array.from({ length: n }, (_, i) => ({ name: `origin/b${i}`, label: 'origin' }))

/** Quantas refs a lista representa: cada item é uma, mais uma por remota do grupo. */
const refsDe = (items: readonly RefItem[]) => items.reduce((total, item) => total + 1 + (item.remotes?.length ?? 0), 0)

describe('limitRefs', () => {
  it('lista vazia: nada visível, nada escondido', () => {
    expect(limitRefs([], sem)).toEqual({ visible: [], hidden: 0, names: [] })
  })

  it('zero, um e dois itens: todos visíveis, com as mesmas referências, sem dica', () => {
    for (const n of [1, 2]) {
      const items = soltas(n)
      const r = limitRefs(items, sem)
      expect(r.visible).toHaveLength(n)
      r.visible.forEach((item, i) => expect(item).toBe(items[i]))
      expect(r.hidden).toBe(0)
      expect(r.names).toEqual([])
    }
  })

  it('três itens: o terceiro some, conta 1 e aparece na dica pelo nome', () => {
    const r = limitRefs(soltas(3), sem)
    expect(r.visible.map((i) => i.ref)).toEqual(['b0', 'b1'])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['b2'])
  })

  it('HEAD destacado depois do segundo lugar continua visível, na ordem, e ocupa a vaga das duas', () => {
    const r = limitRefs([solta('a'), solta('b'), solta('c'), solta('d'), solta('HEAD')], sem)
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'HEAD'])
    expect(r.hidden).toBe(3)
    expect(r.names).toEqual(['b', 'c', 'd'])
  })

  it('`HEAD -> main` depois do segundo lugar continua visível, na ordem, com duas etiquetas no total', () => {
    const r = limitRefs([solta('a'), solta('b'), solta('c'), solta('HEAD -> main')], sem)
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'HEAD -> main'])
    expect(r.hidden).toBe(2)
    expect(r.names).toEqual(['b', 'c'])
  })

  it('`HEAD -> main` na frente continua na frente e a vaga restante vai ao próximo', () => {
    const r = limitRefs([solta('HEAD -> main'), solta('a'), solta('b'), solta('c')], sem)
    expect(r.visible.map((i) => i.ref)).toEqual(['HEAD -> main', 'a'])
    expect(r.hidden).toBe(2)
    expect(r.names).toEqual(['b', 'c'])
  })

  it('`HEAD -> main` agrupado com 199 remotas: fica com 2, esconde 197 e lista 20 nomes', () => {
    const remotes = segmentos(199)
    const r = limitRefs([{ ref: 'HEAD -> main', remotes }], sem)
    expect(r.visible).toEqual([{ ref: 'HEAD -> main', remotes: remotes.slice(0, 2) }])
    expect(r.hidden).toBe(197)
    expect(r.names).toEqual(remotes.slice(2, 22).map((s) => s.name))
  })

  it('200 refs soltas: duas visíveis, 198 escondidas e 20 nomes na ordem', () => {
    const r = limitRefs(soltas(200), sem)
    expect(r.visible.map((i) => i.ref)).toEqual(['b0', 'b1'])
    expect(r.hidden).toBe(198)
    expect(r.names).toHaveLength(20)
    expect(r.names[0]).toBe('b2')
    expect(r.names[19]).toBe('b21')
  })

  it('grupo inteiro escondido conta a local e cada remota, com o nome completo das remotas', () => {
    const r = limitRefs(
      [
        solta('a'),
        solta('b'),
        solta('c'),
        {
          ref: 'main',
          remotes: [
            { name: 'origin/main', label: 'origin' },
            { name: 'upstream/main', label: 'upstream' }
          ]
        }
      ],
      sem
    )
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'b'])
    expect(r.hidden).toBe(4)
    expect(r.names).toEqual(['c', 'main', 'origin/main', 'upstream/main'])
  })

  it('tag escondida entra na dica com `⌂ ` e sem o prefixo `tag: `', () => {
    const r = limitRefs([solta('a'), solta('b'), solta('tag: v1')], sem)
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['⌂ v1'])
  })

  it('vinte escondidas cabem todas na dica', () => {
    const r = limitRefs(soltas(22), sem)
    expect(r.hidden).toBe(20)
    expect(r.names).toHaveLength(20)
  })

  it('vinte e uma escondidas: a dica lista 20 e sobra uma para a linha "e mais"', () => {
    const r = limitRefs(soltas(23), sem)
    expect(r.hidden).toBe(21)
    expect(r.names).toHaveLength(20)
    expect(r.hidden - r.names.length).toBe(1)
  })

  it('grupo visível com três remotas: fica com as duas primeiras e a terceira conta como escondida', () => {
    const r = limitRefs([{ ref: 'main', remotes: segmentos(3) }], sem)
    expect(r.visible).toEqual([{ ref: 'main', remotes: segmentos(2) }])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['origin/b2'])
  })

  it('dois itens com duas remotas cada: nada é escondido e os itens saem com a mesma referência', () => {
    const items: RefItem[] = [
      { ref: 'a', remotes: segmentos(2) },
      { ref: 'b', remotes: segmentos(2) }
    ]
    const r = limitRefs(items, sem)
    expect(r.visible).toHaveLength(2)
    r.visible.forEach((item, i) => expect(item).toBe(items[i]))
    expect(r.hidden).toBe(0)
    expect(r.names).toEqual([])
  })

  it('não muda a entrada', () => {
    const items: RefItem[] = [solta('a'), solta('b'), solta('c'), solta('d'), { ref: 'main', remotes: segmentos(3) }]
    const antes = structuredClone(items)
    limitRefs(items, sem)
    expect(items).toEqual(antes)
  })

  it('refs visíveis mais escondidas somam o total de refs da entrada', () => {
    const entradas: RefItem[][] = [
      [],
      soltas(3),
      soltas(200),
      [solta('HEAD -> main'), { ref: 'main', remotes: segmentos(5) }, solta('x'), solta('tag: v1'), solta('HEAD')],
      [{ ref: 'a', remotes: segmentos(199) }, { ref: 'b', remotes: segmentos(1) }]
    ]
    for (const items of entradas) {
      const r = limitRefs(items, sem)
      expect(refsDe(r.visible) + r.hidden).toBe(refsDe(items))
    }
  })

  it('groupRefs e limitRefs juntos: o HEAD com grupo fica visível e a tag escondida vai para a dica', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    const items = groupRefs(['HEAD -> main', 'origin/main', 'a', 'b', 'c', 'tag: v1'], branches)
    const r = limitRefs(items, branches)
    expect(r.visible.map((i) => i.ref)).toEqual(['HEAD -> main', 'a'])
    expect(r.visible[0].remotes).toEqual([{ name: 'origin/main', label: 'origin' }])
    expect(r.hidden).toBe(3)
    expect(r.names).toEqual(['b', 'c', '⌂ v1'])
  })

  it('groupRefs e limitRefs juntos: a local do grupo, sem pesquisa, ganha de uma etiqueta desconhecida', () => {
    // `main` é local, então vale mais que `a`, `b` e `c` (desconhecidas); o grupo fica e `a` completa as duas vagas.
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    const items = groupRefs(['a', 'b', 'c', 'main', 'origin/main'], branches)
    const r = limitRefs(items, branches)
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'main'])
    expect(r.hidden).toBe(2)
    expect(r.names).toEqual(['b', 'c'])
  })

  it('duas tags antes de `dev` (sem HEAD na linha): `dev` fica e uma tag também, na ordem original', () => {
    const r = limitRefs([solta('tag: v1'), solta('tag: v2'), solta('dev')], mapa(local('dev')))
    expect(r.visible.map((i) => i.ref)).toEqual(['tag: v1', 'dev'])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['⌂ v2'])
  })

  it('atual + tags + local: a atual e a local ficam, e as tags cedem', () => {
    const r = limitRefs([solta('tag: v1'), solta('tag: v2'), solta('main'), solta('HEAD -> dev')], mapa(local('main'), local('dev')))
    expect(r.visible.map((i) => i.ref)).toEqual(['main', 'HEAD -> dev'])
    expect(r.hidden).toBe(2)
    expect(r.names).toEqual(['⌂ v1', '⌂ v2'])
  })

  it('local antes de remota solta: a local fica e a remota solta que sobra é a escondida', () => {
    const r = limitRefs(
      [solta('origin/x'), solta('origin/y'), solta('feature/y')],
      mapa(local('feature/y'), remota('origin', 'x'), remota('origin', 'y'))
    )
    expect(r.visible.map((i) => i.ref)).toEqual(['origin/x', 'feature/y'])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['origin/y'])
  })

  it('3 remotas com a acompanhada em terceiro: ela fica, na ordem do git', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'x'), remota('upstream', 'y'), remota('origin', 'main'))
    const r = limitRefs(
      [
        {
          ref: 'main',
          remotes: [
            { name: 'origin/x', label: 'origin' },
            { name: 'upstream/y', label: 'upstream' },
            { name: 'origin/main', label: 'origin' }
          ]
        }
      ],
      branches
    )
    expect(r.visible[0].remotes?.map((s) => s.name)).toEqual(['origin/x', 'origin/main'])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['upstream/y'])
  })

  it('a acompanhada fica mesmo quando outras duas remotas casam com a pesquisa', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'x'), remota('upstream', 'x'), remota('origin', 'main'))
    const r = limitRefs(
      [
        {
          ref: 'main',
          remotes: [
            { name: 'origin/x', label: 'origin' },
            { name: 'upstream/x', label: 'upstream' },
            { name: 'origin/main', label: 'origin' }
          ]
        }
      ],
      branches,
      'x'
    )
    expect(r.visible[0].remotes?.map((s) => s.name)).toEqual(['origin/x', 'origin/main'])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['upstream/x'])
  })

  it('pesquisa `ramo-150` em 200 refs: a ref que casa fica visível', () => {
    const items = soltas(200).map((item, i) => (i === 150 ? solta('ramo-150') : item))
    const r = limitRefs(items, mapa(local('ramo-150')), 'ramo-150')
    expect(r.visible.map((i) => i.ref)).toEqual(['b0', 'ramo-150'])
    expect(r.hidden).toBe(198)
  })

  it('pesquisa maiúscula: casa do mesmo jeito', () => {
    const items = soltas(200).map((item, i) => (i === 150 ? solta('ramo-150') : item))
    const r = limitRefs(items, mapa(local('ramo-150')), 'RAMO-150')
    expect(r.visible.map((i) => i.ref)).toEqual(['b0', 'ramo-150'])
  })

  it('pesquisa que casa com 30 refs: as duas vagas e os 20 nomes são dos que casam', () => {
    // As que casam estão no fim da lista: a ordem do git sozinha não as escolheria.
    const items = Array.from({ length: 200 }, (_, i) => solta(i >= 170 ? `hit${i}` : `b${i}`))
    const r = limitRefs(items, sem, 'hit')
    expect(r.visible.map((i) => i.ref)).toEqual(['hit170', 'hit171'])
    expect(r.hidden).toBe(198)
    expect(r.names).toEqual(Array.from({ length: 20 }, (_, i) => `hit${i + 172}`))
  })

  it('pesquisa que casa com remota dentro de grupo escondido: o grupo fica visível', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'), remota('upstream', 'dev'))
    const r = limitRefs(
      [
        solta('a'),
        solta('b'),
        solta('c'),
        {
          ref: 'main',
          remotes: [
            { name: 'origin/main', label: 'origin' },
            { name: 'upstream/dev', label: 'upstream' }
          ]
        }
      ],
      branches,
      'dev'
    )
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'main'])
    expect(r.visible[1].remotes?.map((s) => s.name)).toEqual(['origin/main', 'upstream/dev'])
    expect(r.hidden).toBe(2)
    expect(r.names).toEqual(['b', 'c'])
  })

  it('termo de duas palavras prefere a ref que casa com as duas', () => {
    const r = limitRefs([solta('api-v1'), solta('login-old'), solta('api-login')], sem, 'api login')
    expect(r.visible.map((i) => i.ref)).toEqual(['api-v1', 'api-login'])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['login-old'])
  })

  it('pesquisa que não casa com ref nenhuma: o resultado é o mesmo de sem pesquisa', () => {
    const items = soltas(200)
    expect(limitRefs(items, sem, 'zzz')).toEqual(limitRefs(items, sem))
  })

  it('soma com pesquisa: visíveis + escondidas = total de refs da entrada', () => {
    const hits = Array.from({ length: 200 }, (_, i) => solta(i < 30 ? `hit${i}` : `b${i}`))
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'), remota('upstream', 'dev'))
    const grupo: RefItem[] = [
      solta('a'),
      solta('b'),
      solta('c'),
      {
        ref: 'main',
        remotes: [
          { name: 'origin/main', label: 'origin' },
          { name: 'upstream/dev', label: 'upstream' }
        ]
      }
    ]
    for (const [items, query] of [
      [hits, 'hit'],
      [grupo, 'dev']
    ] as const) {
      const r = limitRefs(items, branches, query)
      expect(refsDe(r.visible) + r.hidden).toBe(refsDe(items))
    }
  })
})
