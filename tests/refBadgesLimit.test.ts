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
    expect(limitRefs([])).toEqual({ visible: [], hidden: 0, names: [] })
  })

  it('zero, um e dois itens: todos visíveis, com as mesmas referências, sem dica', () => {
    for (const n of [1, 2]) {
      const items = soltas(n)
      const r = limitRefs(items)
      expect(r.visible).toHaveLength(n)
      r.visible.forEach((item, i) => expect(item).toBe(items[i]))
      expect(r.hidden).toBe(0)
      expect(r.names).toEqual([])
    }
  })

  it('três itens: o terceiro some, conta 1 e aparece na dica pelo nome', () => {
    const r = limitRefs(soltas(3))
    expect(r.visible.map((i) => i.ref)).toEqual(['b0', 'b1'])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['b2'])
  })

  it('HEAD destacado depois do segundo lugar continua visível, na ordem, e ocupa a vaga das duas', () => {
    const r = limitRefs([solta('a'), solta('b'), solta('c'), solta('d'), solta('HEAD')])
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'HEAD'])
    expect(r.hidden).toBe(3)
    expect(r.names).toEqual(['b', 'c', 'd'])
  })

  it('`HEAD -> main` depois do segundo lugar continua visível, na ordem, com duas etiquetas no total', () => {
    const r = limitRefs([solta('a'), solta('b'), solta('c'), solta('HEAD -> main')])
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'HEAD -> main'])
    expect(r.hidden).toBe(2)
    expect(r.names).toEqual(['b', 'c'])
  })

  it('`HEAD -> main` na frente continua na frente e a vaga restante vai ao próximo', () => {
    const r = limitRefs([solta('HEAD -> main'), solta('a'), solta('b'), solta('c')])
    expect(r.visible.map((i) => i.ref)).toEqual(['HEAD -> main', 'a'])
    expect(r.hidden).toBe(2)
    expect(r.names).toEqual(['b', 'c'])
  })

  it('`HEAD -> main` agrupado com 199 remotas: fica com 2, esconde 197 e lista 20 nomes', () => {
    const remotes = segmentos(199)
    const r = limitRefs([{ ref: 'HEAD -> main', remotes }])
    expect(r.visible).toEqual([{ ref: 'HEAD -> main', remotes: remotes.slice(0, 2) }])
    expect(r.hidden).toBe(197)
    expect(r.names).toEqual(remotes.slice(2, 22).map((s) => s.name))
  })

  it('200 refs soltas: duas visíveis, 198 escondidas e 20 nomes na ordem', () => {
    const r = limitRefs(soltas(200))
    expect(r.visible.map((i) => i.ref)).toEqual(['b0', 'b1'])
    expect(r.hidden).toBe(198)
    expect(r.names).toHaveLength(20)
    expect(r.names[0]).toBe('b2')
    expect(r.names[19]).toBe('b21')
  })

  it('grupo inteiro escondido conta a local e cada remota, com o nome completo das remotas', () => {
    const r = limitRefs([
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
    ])
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'b'])
    expect(r.hidden).toBe(4)
    expect(r.names).toEqual(['c', 'main', 'origin/main', 'upstream/main'])
  })

  it('tag escondida entra na dica com `⌂ ` e sem o prefixo `tag: `', () => {
    const r = limitRefs([solta('a'), solta('b'), solta('tag: v1')])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['⌂ v1'])
  })

  it('vinte escondidas cabem todas na dica', () => {
    const r = limitRefs(soltas(22))
    expect(r.hidden).toBe(20)
    expect(r.names).toHaveLength(20)
  })

  it('vinte e uma escondidas: a dica lista 20 e sobra uma para a linha "e mais"', () => {
    const r = limitRefs(soltas(23))
    expect(r.hidden).toBe(21)
    expect(r.names).toHaveLength(20)
    expect(r.hidden - r.names.length).toBe(1)
  })

  it('grupo visível com três remotas: fica com as duas primeiras e a terceira conta como escondida', () => {
    const r = limitRefs([{ ref: 'main', remotes: segmentos(3) }])
    expect(r.visible).toEqual([{ ref: 'main', remotes: segmentos(2) }])
    expect(r.hidden).toBe(1)
    expect(r.names).toEqual(['origin/b2'])
  })

  it('dois itens com duas remotas cada: nada é escondido e os itens saem com a mesma referência', () => {
    const items: RefItem[] = [
      { ref: 'a', remotes: segmentos(2) },
      { ref: 'b', remotes: segmentos(2) }
    ]
    const r = limitRefs(items)
    expect(r.visible).toHaveLength(2)
    r.visible.forEach((item, i) => expect(item).toBe(items[i]))
    expect(r.hidden).toBe(0)
    expect(r.names).toEqual([])
  })

  it('não muda a entrada', () => {
    const items: RefItem[] = [solta('a'), solta('b'), solta('c'), solta('d'), { ref: 'main', remotes: segmentos(3) }]
    const antes = structuredClone(items)
    limitRefs(items)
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
      const r = limitRefs(items)
      expect(refsDe(r.visible) + r.hidden).toBe(refsDe(items))
    }
  })

  it('groupRefs e limitRefs juntos: o HEAD com grupo fica visível e a tag escondida vai para a dica', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    const items = groupRefs(['HEAD -> main', 'origin/main', 'a', 'b', 'c', 'tag: v1'], branches)
    const r = limitRefs(items)
    expect(r.visible.map((i) => i.ref)).toEqual(['HEAD -> main', 'a'])
    expect(r.visible[0].remotes).toEqual([{ name: 'origin/main', label: 'origin' }])
    expect(r.hidden).toBe(3)
    expect(r.names).toEqual(['b', 'c', '⌂ v1'])
  })

  it('groupRefs e limitRefs juntos: grupo escondido conta a local e a remota', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    const items = groupRefs(['a', 'b', 'c', 'main', 'origin/main'], branches)
    const r = limitRefs(items)
    expect(r.visible.map((i) => i.ref)).toEqual(['a', 'b'])
    expect(r.hidden).toBe(3)
    expect(r.names).toEqual(['c', 'main', 'origin/main'])
  })
})
