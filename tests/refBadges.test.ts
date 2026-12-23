import { describe, expect, it } from 'vitest'
import { groupRefs } from '../src/renderer/src/refBadges'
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

describe('groupRefs', () => {
  it('par simples: local atual e remota agrupam com o `✓` no segmento local', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['HEAD -> main', 'origin/main'], branches)).toEqual([
      { ref: 'HEAD -> main', remotes: [{ name: 'origin/main', label: 'origin' }] }
    ])
  })

  it('par simples sem ser a atual: o grupo sai igual, sem prefixo', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['main', 'origin/main'], branches)).toEqual([{ ref: 'main', remotes: [{ name: 'origin/main', label: 'origin' }] }])
  })

  it('dois remotos no mesmo commit viram um grupo só, na ordem das refs', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'), remota('upstream', 'main'))
    expect(groupRefs(['main', 'origin/main', 'upstream/main'], branches)).toEqual([
      {
        ref: 'main',
        remotes: [
          { name: 'origin/main', label: 'origin' },
          { name: 'upstream/main', label: 'upstream' }
        ]
      }
    ])
  })

  it('nome com barra: `feature/x` e `origin/feature/x` agrupam', () => {
    const branches = mapa(local('feature/x', 'origin/feature/x'), remota('origin', 'feature/x'))
    expect(groupRefs(['feature/x', 'origin/feature/x'], branches)).toEqual([
      { ref: 'feature/x', remotes: [{ name: 'origin/feature/x', label: 'origin' }] }
    ])
  })

  // O app preenche `remote` só com a primeira parte do nome (`fullRef.split('/')[2]`): num remoto `my/remote`, o campo é
  // `my`. Por isso essa remota só agrupa pelo upstream, nunca pelo nome.
  it('remoto com barra no nome agrupa pelo upstream, com o nome completo no segmento', () => {
    const branches = mapa(local('main', 'my/remote/main'), remota('my', 'remote/main'))
    expect(groupRefs(['main', 'my/remote/main'], branches)).toEqual([
      { ref: 'main', remotes: [{ name: 'my/remote/main', label: 'my/remote/main' }] }
    ])
  })

  it('remoto com barra no nome sem upstream igual fica solto', () => {
    const branches = mapa(local('main'), remota('my', 'remote/main'))
    expect(groupRefs(['main', 'my/remote/main'], branches)).toEqual([{ ref: 'main' }, { ref: 'my/remote/main' }])
  })

  it('upstream com nome diferente agrupa, e o segmento mostra o nome completo da remota', () => {
    const branches = mapa(local('dev', 'origin/develop'), remota('origin', 'develop'))
    expect(groupRefs(['dev', 'origin/develop'], branches)).toEqual([
      { ref: 'dev', remotes: [{ name: 'origin/develop', label: 'origin/develop' }] }
    ])
  })

  it('o mesmo nome vence o upstream, mesmo quando a local que acompanha vem antes na lista', () => {
    // `dev` acompanha `origin/main`, mas a local `main` tem o mesmo nome e leva a remota.
    const branches = mapa(local('dev', 'origin/main'), local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['dev', 'main', 'origin/main'], branches)).toEqual([
      { ref: 'dev' },
      { ref: 'main', remotes: [{ name: 'origin/main', label: 'origin' }] }
    ])
  })

  it('duas locais com o mesmo upstream: a primeira na ordem das refs leva a remota, e ela entra uma vez só', () => {
    const branches = mapa(local('main', 'origin/develop'), local('dev', 'origin/develop'), remota('origin', 'develop'))
    expect(groupRefs(['main', 'dev', 'origin/develop'], branches)).toEqual([
      { ref: 'main', remotes: [{ name: 'origin/develop', label: 'origin/develop' }] },
      { ref: 'dev' }
    ])
  })

  it('só remota: a etiqueta fica solta, com o nome completo', () => {
    const branches = mapa(remota('origin', 'x'))
    expect(groupRefs(['origin/x', 'tag: v1'], branches)).toEqual([{ ref: 'origin/x' }, { ref: 'tag: v1' }])
  })

  it('só local: sem remota no commit, nada de grupo', () => {
    const branches = mapa(local('main', 'origin/main'), local('feature/y'))
    expect(groupRefs(['main', 'feature/y'], branches)).toEqual([{ ref: 'main' }, { ref: 'feature/y' }])
  })

  it('local com upstream e remota em outro commit: o par não casa e a saída é a entrada', () => {
    // A remota não está nesta linha: só o que está na lista de refs do commit agrupa.
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['main', 'feature/y', 'v1'], branches)).toEqual([{ ref: 'main' }, { ref: 'feature/y' }, { ref: 'v1' }])
  })

  it('origin/HEAD some quando a linha tem grupo do remoto origin', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['HEAD -> main', 'origin/main', 'origin/HEAD'], branches)).toEqual([
      { ref: 'HEAD -> main', remotes: [{ name: 'origin/main', label: 'origin' }] }
    ])
  })

  it('origin/HEAD fica quando não há grupo do remoto origin na linha', () => {
    const branches = mapa(local('main'))
    expect(groupRefs(['main', 'origin/HEAD'], branches)).toEqual([{ ref: 'main' }, { ref: 'origin/HEAD' }])
  })

  it('origin/HEAD com grupo só de upstream: fica, porque o remoto origin não está no grupo', () => {
    const branches = mapa(local('dev', 'upstream/develop'), remota('upstream', 'develop'))
    expect(groupRefs(['dev', 'upstream/develop', 'origin/HEAD'], branches)).toEqual([
      { ref: 'dev', remotes: [{ name: 'upstream/develop', label: 'upstream/develop' }] },
      { ref: 'origin/HEAD' }
    ])
  })

  it('tag de mesmo nome nunca entra no grupo, e fica no lugar dela', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['main', 'tag: main', 'origin/main'], branches)).toEqual([
      { ref: 'main', remotes: [{ name: 'origin/main', label: 'origin' }] },
      { ref: 'tag: main' }
    ])
  })

  it('tag de mesmo nome sem a local no commit não casa com a remota', () => {
    const branches = mapa(remota('origin', 'main'))
    expect(groupRefs(['tag: main', 'origin/main'], branches)).toEqual([{ ref: 'tag: main' }, { ref: 'origin/main' }])
  })

  it('HEAD destacado fica separado, e local e remota ainda agrupam sem destaque', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['HEAD', 'main', 'origin/main'], branches)).toEqual([
      { ref: 'HEAD' },
      { ref: 'main', remotes: [{ name: 'origin/main', label: 'origin' }] }
    ])
  })

  it('lista vazia devolve vazia', () => {
    expect(groupRefs([], mapa())).toEqual([])
  })

  it('ref ausente do mapa fica solta, e o resto agrupa normalmente', () => {
    const branches = mapa(local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['HEAD -> ghost', 'main', 'origin/main'], branches)).toEqual([
      { ref: 'HEAD -> ghost' },
      { ref: 'main', remotes: [{ name: 'origin/main', label: 'origin' }] }
    ])
    expect(groupRefs(['main', 'origin/main'], mapa())).toEqual([{ ref: 'main' }, { ref: 'origin/main' }])
  })

  it('sem par nenhum, a saída equivale à entrada', () => {
    const branches = mapa(local('main'), local('feature/y'))
    const refs = ['HEAD -> main', 'feature/y', 'tag: v1', 'HEAD']
    expect(groupRefs(refs, branches)).toEqual(refs.map((ref) => ({ ref })))
  })

  it('ordem preservada com tag no meio e remota antes da local', () => {
    const branches = mapa(local('feature/x'), local('main', 'origin/main'), remota('origin', 'main'))
    expect(groupRefs(['feature/x', 'tag: v1', 'main', 'origin/main'], branches)).toEqual([
      { ref: 'feature/x' },
      { ref: 'tag: v1' },
      { ref: 'main', remotes: [{ name: 'origin/main', label: 'origin' }] }
    ])
    expect(groupRefs(['origin/main', 'HEAD -> main'], branches)).toEqual([
      { ref: 'HEAD -> main', remotes: [{ name: 'origin/main', label: 'origin' }] }
    ])
  })
})
