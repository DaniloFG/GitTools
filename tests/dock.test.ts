import { describe, expect, it } from 'vitest'
import {
  activateView,
  cloneDock,
  DOCK_VERSION,
  defaultDock,
  effectiveActive,
  effectiveDir,
  findGroup,
  groupsOf,
  hideIn,
  hideView,
  inScreen,
  logicalSide,
  moveView,
  normalize,
  parseDock,
  pinnedIn,
  resizePair,
  revealIn,
  screenOf,
  SCREEN_IDS,
  SCREEN_VIEWS,
  setSizes,
  shownTree,
  STACK_WIDTH,
  toggleIn,
  toggleScreenIn,
  toggleView,
  VIEW_IDS,
  zoneAt,
  type DockNode,
  type DockState,
  type DropTarget,
  type ScreenId,
  type ShownNode,
  type ViewId
} from '../src/renderer/src/dock'

const viewsOf = (state: DockState) => groupsOf(state.root).flatMap((g) => g.views)
const allShown = () => true

/** Aba à frente num grupo, numa tela, pela árvore que o Dock desenha (indefinido se o grupo não aparece nela). */
function frontOf(state: DockState, screen: ScreenId, group: string, available: (view: ViewId) => boolean = allShown): ViewId | undefined {
  const walk = (node: ShownNode): ViewId | undefined =>
    node.kind === 'group' ? (node.id === group ? node.active : undefined) : node.children.map((c) => walk(c.node)).find(Boolean)
  const tree = shownTree(state, (v) => available(v) && inScreen(state, v, screen), screen)
  return tree ? walk(tree) : undefined
}

/** Painéis à vista numa tela (com todos disponíveis), pela árvore que o Dock desenha. */
function shownIn(state: DockState, screen: ScreenId, available: (view: ViewId) => boolean = allShown): ViewId[] {
  const tree = shownTree(state, (v) => available(v) && inScreen(state, v, screen), screen)
  const out: ViewId[] = []
  const walk = (node: ShownNode) => (node.kind === 'group' ? out.push(...node.views) : node.children.forEach((c) => walk(c.node)))
  if (tree) walk(tree)
  return out
}

describe('arranjo padrão', () => {
  it('tem cada painel exatamente uma vez', () => {
    const views = viewsOf(defaultDock())
    expect([...views].sort()).toEqual([...VIEW_IDS].sort())
  })

  it('cada painel pertence a exatamente uma tela', () => {
    const owned = Object.values(SCREEN_VIEWS).flat()
    expect([...owned].sort()).toEqual([...VIEW_IDS].sort())
    for (const screen of SCREEN_IDS) for (const view of SCREEN_VIEWS[screen]) expect(screenOf(view)).toBe(screen)
  })

  it('começa na versão atual, sem nenhum painel fixado', () => {
    expect(defaultDock()).toMatchObject({ version: DOCK_VERSION, hidden: [], pinned: {} })
  })

  it('não repete ids de grupos e divisões', () => {
    const ids: string[] = []
    const walk = (n: DockNode) => {
      ids.push(n.id)
      if (n.kind === 'split') n.children.forEach(walk)
    }
    walk(defaultDock().root)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('validação do arranjo salvo', () => {
  it('lixo ou nada volta ao padrão', () => {
    for (const bad of [undefined, null, 5, 'x', [], {}, { root: 3 }, { root: { kind: 'group', views: [] } }]) {
      expect(parseDock(bad)).toEqual(defaultDock())
    }
  })

  it('ignora painéis desconhecidos e repetidos', () => {
    const state = parseDock({ root: { kind: 'group', id: 'a', views: ['history', 'nada', 'history', 'branches'] } })
    expect(groupsOf(state.root)[0].views.filter((v) => v === 'history')).toHaveLength(1)
    expect([...viewsOf(state)].sort()).toEqual([...VIEW_IDS].sort())
  })

  it('painéis que faltam voltam para perto dos da mesma tela', () => {
    const state = parseDock({
      root: {
        kind: 'split',
        id: 's',
        dir: 'row',
        sizes: [1, 1],
        children: [
          { kind: 'group', id: 'a', views: ['branches'] },
          { kind: 'group', id: 'b', views: ['changes.unstaged'] }
        ]
      }
    })
    expect(findGroup(state, 'changes.staged')?.id).toBe('b')
    expect(findGroup(state, 'commit.diff')).toBeTruthy()
    expect([...viewsOf(state)].sort()).toEqual([...VIEW_IDS].sort())
  })

  it('um layout salvo antes do painel Editor ganha o painel junto dos outros de Arquivos', () => {
    const state = parseDock({
      root: {
        kind: 'split',
        id: 's',
        dir: 'row',
        sizes: [1, 1],
        children: [
          { kind: 'group', id: 'a', views: ['history', 'files.list'] },
          { kind: 'group', id: 'b', views: ['files.blame', 'files.diff'] }
        ]
      }
    })
    expect(findGroup(state, 'files.editor')?.id).toBe('a')
    expect(findGroup(defaultDock(), 'files.editor')?.views).toContain('files.blame')
  })

  it('corrige pesos inválidos, aba escolhida inexistente e divisões com um só filho', () => {
    const state = parseDock({
      root: {
        kind: 'split',
        id: 's',
        dir: 'row',
        sizes: [-1, 'x'],
        children: [{ kind: 'group', id: 'a', views: ['history', 'commit.diff'], active: 'branches' }]
      },
      hidden: ['gitlog', 'gitlog', 'nada']
    })
    const first = groupsOf(state.root).find((g) => g.id === 'a')!
    expect(first.active).toBeUndefined()
    expect(state.hidden).toEqual(['gitlog'])
    const split = parseDock({ root: { kind: 'split', id: 's', dir: 'row', sizes: [-1, 'x'], children: [{ kind: 'group', id: 'a', views: ['history'] }, { kind: 'group', id: 'b', views: ['branches'] }] } })
    expect(split.root.kind === 'split' && split.root.sizes).toEqual([1, 1])
  })

  it('o arranjo padrão sobrevive a salvar e ler de novo', () => {
    const d = defaultDock()
    expect(parseDock(JSON.parse(JSON.stringify(d)))).toEqual(d)
  })
})

describe('normalização', () => {
  it('une divisões do mesmo sentido, repartindo o peso', () => {
    const tree: DockNode = {
      kind: 'split',
      id: 'a',
      dir: 'row',
      sizes: [1, 2],
      children: [
        { kind: 'group', id: 'x', views: ['history'] },
        {
          kind: 'split',
          id: 'b',
          dir: 'row',
          sizes: [1, 3],
          children: [
            { kind: 'group', id: 'y', views: ['branches'] },
            { kind: 'group', id: 'z', views: ['gitlog'] }
          ]
        }
      ]
    }
    const out = normalize(tree)!
    expect(out.kind === 'split' && out.children.map((c) => c.id)).toEqual(['x', 'y', 'z'])
    expect(out.kind === 'split' && out.sizes).toEqual([1, 0.5, 1.5])
  })

  it('remove grupos vazios', () => {
    expect(normalize({ kind: 'group', id: 'a', views: [] })).toBeNull()
    const out = normalize({ kind: 'split', id: 's', dir: 'row', sizes: [1, 1], children: [{ kind: 'group', id: 'a', views: [] }, { kind: 'group', id: 'b', views: ['history'] }] })
    expect(out).toMatchObject({ kind: 'group', id: 'b' })
  })
})

describe('mover painéis', () => {
  it('qualquer painel vira aba de qualquer grupo', () => {
    const state = moveView(defaultDock(), 'commit.diff', { kind: 'tabs', group: 'g-branches' })
    expect(findGroup(state, 'commit.diff')?.id).toBe('g-branches')
    expect(findGroup(state, 'commit.diff')?.active).toBe('commit.diff')
    expect([...viewsOf(state)].sort()).toEqual([...VIEW_IDS].sort())
  })

  it('reordena abas dentro do grupo usando o índice de antes da mudança', () => {
    const base = parseDock({ root: { kind: 'group', id: 'g', views: ['history', 'branches', 'gitlog'] } })
    const g = () => groupsOf(base.root)[0].views.slice(0, 3)
    expect(g()).toEqual(['history', 'branches', 'gitlog'])
    expect(groupsOf(moveView(base, 'history', { kind: 'tabs', group: 'g', index: 3 }).root)[0].views.slice(0, 3)).toEqual(['branches', 'gitlog', 'history'])
    expect(groupsOf(moveView(base, 'gitlog', { kind: 'tabs', group: 'g', index: 0 }).root)[0].views.slice(0, 3)).toEqual(['gitlog', 'history', 'branches'])
  })

  it('divide um grupo e põe o painel no lado escolhido', () => {
    const parentOf = (root: DockNode, id: string): { parent: DockNode & { kind: 'split' }; index: number } | null => {
      if (root.kind === 'group') return null
      const index = root.children.findIndex((c) => c.kind === 'group' && c.id === id)
      if (index >= 0) return { parent: root, index }
      for (const c of root.children) {
        const found = parentOf(c, id)
        if (found) return found
      }
      return null
    }
    for (const [side, dir, before] of [['left', 'row', true], ['right', 'row', false], ['top', 'column', true], ['bottom', 'column', false]] as const) {
      const state = moveView(defaultDock(), 'gitlog', { kind: 'split', group: 'g-branches', side })
      const branches = parentOf(state.root, 'g-branches')!
      const log = parentOf(state.root, findGroup(state, 'gitlog')!.id)!
      // Os dois ficam lado a lado na mesma divisão, com o log do lado escolhido.
      expect(log.parent.id, side).toBe(branches.parent.id)
      expect(branches.parent.dir, side).toBe(dir)
      expect(log.index - branches.index, side).toBe(before ? -1 : 1)
    }
  })

  it('solta na borda da janela ocupando um quarto do espaço', () => {
    const state = moveView(defaultDock(), 'history', { kind: 'edge', side: 'bottom' })
    expect(findGroup(state, 'history')?.views).toEqual(['history'])
    const root = state.root
    expect(root.kind).toBe('split')
    if (root.kind === 'split') {
      expect(root.dir).toBe('column')
      expect(root.children.at(-1)).toMatchObject({ kind: 'group' })
      const share = root.sizes.at(-1)! / root.sizes.reduce((a, b) => a + b, 0)
      expect(share).toBeCloseTo(0.25)
    }
  })

  it('soltar na borda direita de uma janela dividida em colunas reaproveita a divisão', () => {
    const state = moveView(defaultDock(), 'gitlog', { kind: 'edge', side: 'right' })
    const root = state.root
    expect(root.kind === 'split' && root.dir).toBe('row')
    // A divisão do centro, que ficou só com a coluna de cima, passa a fazer parte da raiz.
    expect(root.kind === 'split' && root.children).toHaveLength(4)
    expect(root.kind === 'split' && root.children.at(-1)).toMatchObject({ kind: 'group', views: ['gitlog'] })
  })

  it('grupos que ficam vazios somem e o espaço volta para os vizinhos', () => {
    const before = groupsOf(defaultDock().root).length
    const state = moveView(defaultDock(), 'gitlog', { kind: 'tabs', group: 'g-main' })
    expect(groupsOf(state.root)).toHaveLength(before - 1)
    expect(groupsOf(state.root).some((g) => g.id === 'g-log')).toBe(false)
  })

  it('soltar o único painel de um grupo sobre o próprio grupo não muda nada', () => {
    const d = defaultDock()
    expect(moveView(d, 'branches', { kind: 'split', group: 'g-branches', side: 'right' })).toBe(d)
    expect(moveView(d, 'branches', { kind: 'tabs', group: 'g-branches' })).toBe(d)
  })

  it('não mexe no estado original e mostra o painel movido', () => {
    const original = hideView(defaultDock(), 'commit.diff')
    const snapshot = JSON.stringify(original)
    const moved = moveView(original, 'commit.diff', { kind: 'split', group: 'g-main', side: 'bottom' })
    expect(JSON.stringify(original)).toBe(snapshot)
    expect(moved.hidden).not.toContain('commit.diff')
  })

  it('sempre mantém cada painel exatamente uma vez, mesmo após muitos movimentos', () => {
    let state = defaultDock()
    const sides = ['left', 'right', 'top', 'bottom'] as const
    VIEW_IDS.forEach((view, i) => {
      const groups = groupsOf(state.root)
      const target = groups[(i * 7) % groups.length]
      const move = i % 3
      state = moveView(state, view, move === 0 ? { kind: 'tabs', group: target.id, index: i % 2 } : move === 1 ? { kind: 'split', group: target.id, side: sides[i % 4] } : { kind: 'edge', side: sides[(i + 1) % 4] })
      expect([...viewsOf(state)].sort(), `depois de mover ${view}`).toEqual([...VIEW_IDS].sort())
      expect(parseDock(JSON.parse(JSON.stringify(state))).root).toEqual(state.root)
    })
  })
})

describe('mostrar e esconder', () => {
  it('esconde e mostra sem tirar o painel do lugar', () => {
    const hidden = hideView(defaultDock(), 'gitlog')
    expect(hidden.hidden).toEqual(['gitlog'])
    expect(findGroup(hidden, 'gitlog')?.id).toBe('g-log')
    expect(toggleView(hidden, 'gitlog').hidden).toEqual([])
    expect(toggleView(defaultDock(), 'gitlog').hidden).toEqual(['gitlog'])
  })

  it('ativar um painel o mostra e o escolhe na aba do grupo', () => {
    const state = activateView(hideView(defaultDock(), 'changes.unstaged'), 'changes.unstaged')
    expect(state.hidden).toEqual([])
    expect(findGroup(state, 'changes.unstaged')?.active).toBe('changes.unstaged')
    const d = defaultDock()
    expect(activateView(d, 'history')).toBe(d)
    // Grupo sem aba escolhida: a primeira já está à frente.
    expect(activateView(d, 'branches')).toBe(d)
  })

  it('cada tela põe à frente os próprios painéis, só os disponíveis', () => {
    const noStaged = (v: ViewId) => v !== 'changes.staged' && v !== 'changes.conflicts' && v !== 'changes.files'
    const state = defaultDock()
    expect(frontOf(state, 'changes', 'g-main', noStaged)).toBe('changes.unstaged')
    expect(frontOf(state, 'changes', 'g-extra', noStaged)).toBe('changes.commit')
    expect(frontOf(state, 'changes', 'g-diff', noStaged)).toBe('changes.diff')
    // Indisponível: não aparece, e a escolhida do grupo continua a do Histórico.
    expect(frontOf(state, 'changes', 'g-side', noStaged)).toBeUndefined()
    expect(findGroup(state, 'changes.staged')?.active).toBe('commit.message')
    expect(shownIn(state, 'changes', noStaged)).not.toContain('changes.staged')
  })

  it('guarda os pesos de uma divisão válida e recusa os inválidos', () => {
    const d = defaultDock()
    const next = setSizes(d, 'd1', [1, 3])
    expect(next.root.kind === 'split' && next.root.sizes).toEqual([1, 3])
    expect(setSizes(d, 'd1', [1])).toBe(d)
    expect(setSizes(d, 'd1', [1, -2])).toBe(d)
    expect(setSizes(d, 'nao-existe', [1, 1])).toBe(d)
  })
})

describe('o que aparece na tela', () => {
  const hiddenSet = (...views: ViewId[]) => (v: ViewId) => !views.includes(v)

  it('grupos sem abas visíveis somem e a divisão com um só filho vira o próprio filho', () => {
    const tree = shownTree(defaultDock(), hiddenSet('branches', 'tags', 'stashes'))!
    // Sem a barra lateral (Branches, Tags e Stashes), a raiz passa a ser a coluna do centro.
    expect(tree.kind).toBe('split')
    if (tree.kind === 'split') expect(tree.dir).toBe('column')
  })

  it('a aba que aparece é a escolhida; se ela está escondida, a primeira visível', () => {
    const g = groupsOf(defaultDock().root).find((x) => x.id === 'g-main')!
    expect(effectiveActive(g, allShown)).toBe('history')
    expect(effectiveActive(g, hiddenSet('history'))).toBe('changes.unstaged')
    expect(effectiveActive(g, () => false)).toBeNull()
  })

  it('guarda o índice original de cada filho, para redimensionar mesmo com filhos escondidos', () => {
    const tree = shownTree(defaultDock(), hiddenSet('changes.conflicts'))!
    const find = (n: ShownNode): ShownNode | null => (n.kind === 'split' ? (n.id === 'd3' ? n : n.children.map((c) => find(c.node)).find(Boolean) ?? null) : null)
    const d3 = find(tree)
    expect(d3?.kind === 'split' && d3.children.map((c) => c.index)).toEqual([0, 1])
    // d4 só tem a lista principal visível (sem conflitos): vira o próprio grupo.
    expect(d3?.kind === 'split' && d3.children[0].node.kind).toBe('group')
  })

  it('tudo escondido não deixa nada', () => {
    expect(shownTree(defaultDock(), () => false)).toBeNull()
  })
})

describe('redimensionar e soltar', () => {
  it('divide o espaço de dois vizinhos mantendo a soma dos pesos', () => {
    const [a, b] = resizePair(1, 3, 100, 300, 100, 50, 50)
    expect(a + b).toBeCloseTo(4)
    expect(a / (a + b)).toBeCloseTo(0.5)
  })

  it('respeita os tamanhos mínimos', () => {
    const [a] = resizePair(1, 1, 200, 200, -500, 80, 80)
    expect(a / 2).toBeCloseTo(80 / 400)
    const [, b] = resizePair(1, 1, 200, 200, 500, 80, 80)
    expect(b / 2).toBeCloseTo(80 / 400)
  })

  it('zona de soltar: centro vira aba, perto das bordas divide', () => {
    const rect = { left: 0, top: 0, width: 400, height: 200 }
    expect(zoneAt(200, 100, rect)).toBe('center')
    expect(zoneAt(10, 100, rect)).toBe('left')
    expect(zoneAt(390, 100, rect)).toBe('right')
    expect(zoneAt(200, 5, rect)).toBe('top')
    expect(zoneAt(200, 195, rect)).toBe('bottom')
  })

  it('em idiomas da direita para a esquerda esquerda e direita se invertem', () => {
    expect(logicalSide('left', true)).toBe('right')
    expect(logicalSide('right', true)).toBe('left')
    expect(logicalSide('top', true)).toBe('top')
    expect(logicalSide('left', false)).toBe('left')
  })
})

describe('cada menu mostra os seus painéis', () => {
  it('no arranjo padrão, cada tela mostra exatamente os próprios painéis', () => {
    for (const screen of SCREEN_IDS) {
      expect([...shownIn(defaultDock(), screen)].sort(), screen).toEqual([...SCREEN_VIEWS[screen]].sort())
    }
  })

  it('Arquivos não mostra o diff das alterações, o commit nem a comparação', () => {
    const shown = shownIn(defaultDock(), 'files')
    expect(shown).toEqual(expect.arrayContaining(['files.list', 'files.diff', 'files.editor', 'files.blame', 'files.history']))
    for (const alien of ['changes.diff', 'changes.unstaged', 'changes.staged', 'commit.diff', 'compare.diff', 'gitlog', 'branches']) expect(shown).not.toContain(alien)
  })

  it('um painel de outra tela só aparece onde foi fixado, e o fixado persiste ao trocar de menu', () => {
    let state = revealIn(defaultDock(), 'changes.diff', 'files')
    expect(inScreen(state, 'changes.diff', 'files')).toBe(true)
    expect(inScreen(state, 'changes.diff', 'history')).toBe(false)
    expect(pinnedIn(state, 'files')).toEqual(['changes.diff'])
    // Uma ação leva a um painel do Histórico, do mesmo grupo.
    state = activateView(state, 'commit.diff')
    expect(shownIn(state, 'history')).not.toContain('changes.diff')
    expect(shownIn(state, 'files')).toContain('changes.diff')
    expect(frontOf(state, 'files', 'g-diff')).toBe('changes.diff')
  })

  it('mostrar os painéis da própria tela não fixa painéis de outras telas', () => {
    const state = SCREEN_VIEWS.files.reduce((s, v) => revealIn(s, v, 'files'), defaultDock())
    expect(state.pinned).toEqual({})
  })

  it('desfixar tira o painel só daquela tela; o próprio painel de outra tela não é afetado', () => {
    const pinned = revealIn(revealIn(defaultDock(), 'changes.diff', 'files'), 'changes.diff', 'compare')
    const out = hideIn(pinned, 'changes.diff', 'files')
    expect(pinnedIn(out, 'files')).toEqual([])
    expect(pinnedIn(out, 'compare')).toEqual(['changes.diff'])
    expect(out.pinned).not.toHaveProperty('files')
    // Desfixar algo que não estava fixado não muda nada.
    expect(hideIn(out, 'changes.diff', 'files')).toBe(out)
  })

  it('esconder o painel na própria tela não tira o fixado em outra', () => {
    const state = hideIn(revealIn(defaultDock(), 'changes.diff', 'files'), 'changes.diff', 'changes')
    expect(state.hidden).toContain('changes.diff')
    expect(inScreen(state, 'changes.diff', 'changes')).toBe(false)
    expect(inScreen(state, 'changes.diff', 'files')).toBe(true)
    // E mostrar de volta na própria tela não desfixa nada.
    expect(revealIn(state, 'changes.diff', 'changes').hidden).toEqual([])
  })

  it('esconder na própria tela vale só para ela (o painel continua mostrado em outra onde foi fixado)', () => {
    const state = hideIn(revealIn(defaultDock(), 'commit.diff', 'files'), 'commit.diff', 'history')
    expect(inScreen(state, 'commit.diff', 'history')).toBe(false)
    expect(inScreen(state, 'commit.diff', 'files')).toBe(true)
  })

  it('mostrar ou esconder um painel alterna na tela dada', () => {
    const fixed = toggleIn(defaultDock(), 'gitlog', 'history')
    expect(pinnedIn(fixed, 'history')).toEqual(['gitlog'])
    expect(inScreen(fixed, 'gitlog', 'gitlog')).toBe(true)
    expect(toggleIn(fixed, 'gitlog', 'history').pinned).toEqual({})
    const hidden = toggleIn(defaultDock(), 'gitlog', 'gitlog')
    expect(hidden.hidden).toEqual(['gitlog'])
    expect(toggleIn(hidden, 'gitlog', 'gitlog').hidden).toEqual([])
  })

  it('a barra de Branches entra e sai da tela aberta, sem mexer nas outras telas', () => {
    const inHistory = toggleScreenIn(defaultDock(), 'branches', 'history')
    expect(shownIn(inHistory, 'history')).toEqual(expect.arrayContaining(['branches', 'tags', 'stashes', 'history']))
    expect(pinnedIn(inHistory, 'history')).toEqual(['branches', 'tags', 'stashes'])
    expect(toggleScreenIn(inHistory, 'branches', 'history').pinned).toEqual({})
    // Dentro da própria tela, esconder é esconder o menu inteiro; mostrar de novo traz tudo.
    const hiddenInOwn = toggleScreenIn(defaultDock(), 'branches', 'branches')
    expect(hiddenInOwn.hidden.sort()).toEqual(['branches', 'stashes', 'tags'])
    expect(toggleScreenIn(hiddenInOwn, 'branches', 'branches').hidden).toEqual([])
  })

  it('a barra de Branches ignora painéis indisponíveis', () => {
    const noTags = (v: ViewId) => v !== 'tags'
    const state = toggleScreenIn(defaultDock(), 'branches', 'history', noTags)
    expect(pinnedIn(state, 'history')).toEqual(['branches', 'stashes'])
  })

  it('mover um painel fixado não o desfixa', () => {
    const state = moveView(revealIn(defaultDock(), 'changes.diff', 'files'), 'changes.diff', { kind: 'tabs', group: 'g-branches' })
    expect(pinnedIn(state, 'files')).toEqual(['changes.diff'])
    expect(inScreen(state, 'changes.diff', 'files')).toBe(true)
  })
})

describe('aba escolhida em cada tela', () => {
  /** Editor escolhido em Files e, depois, o diff do commit no Histórico: os dois moram no grupo do diff. */
  const mixed = () => activateView(activateView(defaultDock(), 'files.editor'), 'commit.diff')
  const diffGroup = (state: DockState) => groupsOf(state.root).find((g) => g.id === 'g-diff')!

  it('um grupo que mistura telas mostra em cada uma a aba escolhida nela', () => {
    const state = mixed()
    expect(frontOf(state, 'files', 'g-diff')).toBe('files.editor')
    expect(frontOf(state, 'history', 'g-diff')).toBe('commit.diff')
  })

  it('ocultar a aba escolhida cai na escolhida antes dela na tela', () => {
    const chosen = activateView(activateView(defaultDock(), 'files.editor'), 'files.blame')
    expect(diffGroup(chosen).recent).toEqual(['files.editor', 'commit.diff'])
    expect(frontOf(hideView(chosen, 'files.blame'), 'files', 'g-diff')).toBe('files.editor')
  })

  it('no arranjo padrão a primeira visita a Files mostra o Blame', () => {
    expect(frontOf(defaultDock(), 'files', 'g-diff')).toBe('files.blame')
  })

  it('no arranjo padrão a primeira visita a Branches mostra Stashes', () => {
    expect(frontOf(defaultDock(), 'branches', 'g-more')).toBe('stashes')
  })

  it('ler do disco mantém as abas recentes válidas e descarta o resto', () => {
    const read = (recent: unknown) =>
      parseDock({
        root: {
          kind: 'split',
          id: 's',
          dir: 'row',
          sizes: [1, 1],
          children: [
            { kind: 'group', id: 'a', views: ['history', 'branches', 'gitlog'], active: 'history', ...(recent === undefined ? {} : { recent }) },
            { kind: 'group', id: 'b', views: ['commit.diff'] }
          ]
        }
      })
    const a = (state: DockState) => groupsOf(state.root).find((g) => g.id === 'a')!
    expect(a(read(['gitlog', 'nada', 'gitlog', 'history', 'commit.diff', 7, 'tags', 'branches'])).recent).toEqual(['gitlog', 'branches'])
    for (const bad of ['gitlog', 3, {}, null, [], ['history']]) expect(a(read(bad))).not.toHaveProperty('recent')
    expect(a(read(undefined))).not.toHaveProperty('recent')
  })

  it('mover um painel para outro grupo o tira das recentes do grupo de origem', () => {
    const state = mixed()
    const moved = moveView(state, 'files.editor', { kind: 'tabs', group: 'g-branches' })
    expect(diffGroup(moved).recent).toEqual(['files.blame'])
    expect(findGroup(moved, 'files.editor')).not.toHaveProperty('recent')
    // Sair o painel escolhido não faz dele uma recente do grupo que ficou.
    expect(diffGroup(moveView(state, 'commit.diff', { kind: 'tabs', group: 'g-branches' })).recent).toEqual(['files.editor', 'files.blame'])
  })

  it('reordenar dentro do grupo guarda a escolha anterior', () => {
    const state = mixed()
    const other = diffGroup(moveView(state, 'files.blame', { kind: 'tabs', group: 'g-diff', index: 0 }))
    expect([other.active, other.recent]).toEqual(['files.blame', ['commit.diff', 'files.editor']])
    const same = diffGroup(moveView(state, 'commit.diff', { kind: 'tabs', group: 'g-diff', index: 6 }))
    expect([same.active, same.recent]).toEqual(['commit.diff', ['files.editor', 'files.blame']])
  })

  it('a normalização tira das recentes o que não é do grupo, o repetido e a própria escolhida', () => {
    const views: ViewId[] = ['history', 'branches']
    expect(normalize({ kind: 'group', id: 'a', views, active: 'history', recent: ['gitlog', 'branches', 'history', 'branches'] })).toMatchObject({ recent: ['branches'] })
    expect(normalize({ kind: 'group', id: 'a', views, active: 'history', recent: ['gitlog', 'history'] })).not.toHaveProperty('recent')
  })

  it('a cópia do arranjo não divide a lista de recentes com o original', () => {
    const state = mixed()
    diffGroup(cloneDock(state)).recent!.push('compare.diff')
    expect(diffGroup(state).recent).toEqual(['files.editor', 'files.blame'])
  })

  it('sem escolhida mas com recentes, ativar a primeira aba grava a escolha', () => {
    // Tirar a escolhida deixa o grupo sem ela: quem aparece em cada tela passa a depender das recentes.
    const state = moveView(defaultDock(), 'commit.diff', { kind: 'tabs', group: 'g-branches' })
    expect(diffGroup(state).active).toBeUndefined()
    const next = activateView(state, 'changes.diff')
    expect(diffGroup(next).active).toBe('changes.diff')
    expect(frontOf(next, 'files', 'g-diff')).toBe('files.blame')
  })

  it('o que o Histórico escolhe não passa à frente do que foi escolhido em Files, com o diff do commit fixado lá', () => {
    let state = revealIn(defaultDock(), 'commit.diff', 'files')
    state = activateView(state, 'files.editor', 'files')
    state = revealIn(state, 'commit.diff', 'history')
    expect(frontOf(state, 'files', 'g-diff')).toBe('files.editor')
    expect(frontOf(state, 'history', 'g-diff')).toBe('commit.diff')
  })

  it('o fixado escolhido numa tela continua lá depois de outra aba ser escolhida na tela dona', () => {
    let state = revealIn(revealIn(defaultDock(), 'stashes', 'files'), 'tags', 'files')
    state = activateView(state, 'stashes', 'branches')
    expect(frontOf(state, 'files', 'g-more')).toBe('tags')
    expect(frontOf(state, 'branches', 'g-more')).toBe('stashes')
  })

  it('desfixar o painel escolhido volta à aba usada antes naquela tela', () => {
    let state = activateView(defaultDock(), 'files.editor', 'files')
    state = revealIn(revealIn(state, 'commit.diff', 'files'), 'commit.diff', 'history')
    expect(frontOf(state, 'files', 'g-diff')).toBe('commit.diff')
    expect(frontOf(hideIn(state, 'commit.diff', 'files'), 'files', 'g-diff')).toBe('files.editor')
  })

  it('arranjo gravado sem a escolha por tela é lido igual, e o Histórico não tira a aba que Files mostrava', () => {
    const saved = defaultDock()
    Object.assign(diffGroup(saved), { active: 'files.editor', recent: ['commit.diff', 'files.blame'] })
    saved.pinned = { files: ['commit.diff'] }
    const read = parseDock(JSON.parse(JSON.stringify(saved)))
    expect(read).toEqual(saved)
    expect(diffGroup(read)).not.toHaveProperty('chosen')
    expect(frontOf(read, 'files', 'g-diff')).toBe('files.editor')

    // Sem clique nenhum em Files, e também depois de clicar na aba que já estava à frente.
    for (const before of [read, activateView(read, 'files.editor', 'files')]) {
      expect(frontOf(revealIn(before, 'commit.diff', 'history'), 'files', 'g-diff')).toBe('files.editor')
    }
  })

  it('fixar um painel numa tela não troca a aba que a tela dona dele mostrava', () => {
    const state = revealIn(defaultDock(), 'tags', 'files')
    expect(frontOf(state, 'branches', 'g-more')).toBe('stashes')
    expect(frontOf(state, 'files', 'g-more')).toBe('tags')
  })

  it('com a aba escolhida oculta, a tela fica na que estava à frente, e não na que outra tela escolher', () => {
    const state = defaultDock()
    Object.assign(diffGroup(state), { active: 'files.editor', recent: ['files.blame', 'commit.diff'], chosen: { files: 'files.editor' } })
    state.pinned = { files: ['commit.diff'] }
    state.hidden = ['files.editor']
    expect(frontOf(state, 'files', 'g-diff')).toBe('files.blame')
    expect(frontOf(revealIn(state, 'commit.diff', 'history'), 'files', 'g-diff')).toBe('files.blame')
  })

  it('mover em outra tela um painel fixado não o põe à frente de quem o fixou', () => {
    const state = revealIn(defaultDock(), 'gitlog', 'files')
    const moved = moveView(state, 'gitlog', { kind: 'tabs', group: 'g-diff' }, 'gitlog')
    expect(frontOf(moved, 'files', 'g-diff')).toBe('files.blame')
    expect(frontOf(moved, 'gitlog', 'g-diff')).toBe('gitlog')
  })

  it('escolher de novo o que a tela já tinha escolhido não muda o arranjo', () => {
    let state = revealIn(defaultDock(), 'commit.diff', 'files')
    state = revealIn(activateView(state, 'files.editor', 'files'), 'commit.diff', 'history')
    // Outra tela pôs outra aba como `active`, mas em Files a escolha continua a mesma.
    expect(activateView(state, 'files.editor', 'files')).toBe(state)
    // Escondido, o painel precisa voltar mesmo sendo o escolhido da tela.
    const hidden = hideView(state, 'files.editor')
    expect(activateView(hidden, 'files.editor', 'files').hidden).toEqual([])
    // Sem fixados, a aba já à frente continua não gravando nada.
    const d = defaultDock()
    expect(activateView(d, 'history', 'history')).toBe(d)
    expect(activateView(d, 'branches', 'branches')).toBe(d)
  })

  it('ler do disco mantém a escolha por tela válida e descarta o resto', () => {
    const read = (chosen: unknown) =>
      parseDock({
        root: {
          kind: 'split',
          id: 's',
          dir: 'row',
          sizes: [1, 1],
          children: [
            { kind: 'group', id: 'a', views: ['history', 'branches', 'gitlog'], chosen },
            { kind: 'group', id: 'b', views: ['commit.diff'] }
          ]
        }
      })
    const a = (state: DockState) => groupsOf(state.root).find((g) => g.id === 'a')!
    expect(a(read({ history: 'history', files: 'gitlog' })).chosen).toEqual({ history: 'history', files: 'gitlog' })
    expect(a(read({ history: 'history', nope: 'history', files: 'commit.diff', changes: 'nada', compare: 7 })).chosen).toEqual({ history: 'history' })
    for (const bad of ['history', 3, {}, null, [], ['history'], { nope: 'history' }, { files: 'commit.diff' }]) expect(a(read(bad))).not.toHaveProperty('chosen')
    const state = mixed()
    expect(parseDock(JSON.parse(JSON.stringify(state)))).toEqual(state)
    expect(diffGroup(state).chosen).toEqual({ files: 'files.editor', history: 'commit.diff' })
  })

  it('mover um painel o tira da escolha do grupo de origem e o registra no de destino, na tela dada', () => {
    const state = mixed()
    const moved = moveView(state, 'files.editor', { kind: 'tabs', group: 'g-branches' })
    expect(diffGroup(moved).chosen).toEqual({ history: 'commit.diff' })
    expect(findGroup(moved, 'files.editor')?.chosen).toEqual({ files: 'files.editor' })
    const split = moveView(state, 'commit.diff', { kind: 'split', group: 'g-diff', side: 'left' })
    expect(diffGroup(split).chosen).toEqual({ files: 'files.editor' })

    const inCompare = moveView(revealIn(defaultDock(), 'gitlog', 'compare'), 'gitlog', { kind: 'tabs', group: 'g-diff' }, 'compare')
    expect(diffGroup(inCompare).chosen).toEqual({ compare: 'gitlog' })
    expect(frontOf(inCompare, 'compare', 'g-diff')).toBe('gitlog')
  })

  it('a cópia do arranjo não divide a escolha por tela com o original', () => {
    const state = mixed()
    diffGroup(cloneDock(state)).chosen!.files = 'files.blame'
    expect(diffGroup(state).chosen!.files).toBe('files.editor')
  })

  it('sem painéis fixados, a aba à frente em cada tela é a mesma das abas recentes', () => {
    const sides = ['left', 'right', 'top', 'bottom'] as const
    let state = defaultDock()
    /** Vezes em que a escolha da tela não era a `active`: prova que a sequência exercita a regra nova. */
    let relevant = 0
    for (let i = 0; i < 600; i++) {
      const view = VIEW_IDS[(i * 7 + (i >> 3)) % VIEW_IDS.length]
      const groups = groupsOf(state.root)
      // Poucos destinos, para os grupos juntarem painéis de várias telas.
      const target = groups[(i * 5) % Math.min(3, groups.length)].id
      if (i % 12 === 5) state = moveView(state, view, { kind: 'split', group: target, side: sides[(i >> 2) % 4] })
      else if (i % 12 === 11) state = moveView(state, view, { kind: 'edge', side: sides[(i >> 2) % 4] })
      else if (i % 6 === 3) state = moveView(state, view, { kind: 'tabs', group: target, index: i % 3 })
      else if (i % 6 === 1) state = hideView(state, view)
      else state = activateView(state, view)
      for (const screen of SCREEN_IDS) {
        const shown = (v: ViewId) => inScreen(state, v, screen)
        for (const g of groupsOf(state.root)) {
          const front = effectiveActive(g, shown, screen)
          expect(front, `passo ${i}, ${screen}, ${g.id}`).toBe(effectiveActive(g, shown))
          if (g.chosen?.[screen] && g.chosen[screen] === front && front !== g.active) relevant++
        }
      }
    }
    expect(state.pinned).toEqual({})
    expect(relevant).toBeGreaterThan(0)
  })
})

describe('painel oculto na tela dele e fixado em outra', () => {
  /** O diff do commit fixado em Files e, depois, fechado no Histórico (a tela dele). */
  const closedAtHome = () => hideIn(revealIn(defaultDock(), 'commit.diff', 'files'), 'commit.diff', 'history')

  it('escolher o painel onde foi fixado não o reexibe na tela dele', () => {
    const state = activateView(closedAtHome(), 'files.editor', 'files')
    for (const next of [activateView(state, 'commit.diff', 'files'), revealIn(state, 'commit.diff', 'files')]) {
      expect(next.hidden).toEqual(['commit.diff'])
      expect(inScreen(next, 'commit.diff', 'history')).toBe(false)
      expect(frontOf(next, 'files', 'g-diff')).toBe('commit.diff')
    }
  })

  it('clicar no fixado que já está à frente não muda o arranjo, mesmo oculto na tela dele', () => {
    // Antes e depois de a escolha de Files ficar gravada.
    const pinned = closedAtHome()
    const chosen = activateView(activateView(pinned, 'files.editor', 'files'), 'commit.diff', 'files')
    for (const state of [pinned, chosen]) {
      expect(frontOf(state, 'files', 'g-diff')).toBe('commit.diff')
      expect(activateView(state, 'commit.diff', 'files')).toBe(state)
      expect(revealIn(state, 'commit.diff', 'files')).toBe(state)
    }
  })

  it('mostrar o painel na tela dele o reexibe', () => {
    const state = revealIn(closedAtHome(), 'commit.diff', 'history')
    expect(state.hidden).toEqual([])
    expect(frontOf(state, 'history', 'g-diff')).toBe('commit.diff')
  })

  it('mover o painel onde foi fixado o mantém oculto na tela dele; movê-lo nela o reexibe', () => {
    const targets: DropTarget[] = [
      { kind: 'tabs', group: 'g-branches' },
      { kind: 'split', group: 'g-main', side: 'bottom' },
      { kind: 'edge', side: 'right' }
    ]
    for (const target of targets) {
      const fromFiles = moveView(closedAtHome(), 'commit.diff', target, 'files')
      expect(fromFiles.hidden, target.kind).toEqual(['commit.diff'])
      expect(frontOf(fromFiles, 'files', findGroup(fromFiles, 'commit.diff')!.id), target.kind).toBe('commit.diff')
      expect(moveView(closedAtHome(), 'commit.diff', target, 'history').hidden, target.kind).toEqual([])
      expect(moveView(closedAtHome(), 'commit.diff', target).hidden, target.kind).toEqual([])
    }
  })
})

describe('versão do arranjo guardado', () => {
  it('layout da versão 1 (sem versão nem fixados) é lido sem perder árvore nem escondidos', () => {
    const d = hideView(defaultDock(), 'gitlog')
    const { version: _version, pinned: _pinned, ...legacy } = JSON.parse(JSON.stringify(d)) as DockState
    const state = parseDock({ ...legacy, hidden: ['gitlog'] })
    expect(state.version).toBe(DOCK_VERSION)
    expect(state.pinned).toEqual({})
    expect(state.root).toEqual(d.root)
    expect(state.hidden).toEqual(['gitlog'])
    // Nenhuma tela ganha painéis de outra só por causa da migração.
    expect(shownIn(state, 'history')).not.toContain('changes.diff')
  })

  it('um arranjo sem versão e sem fixados é o mesmo arranjo padrão', () => {
    const d = defaultDock()
    const { version: _version, pinned: _pinned, ...legacy } = JSON.parse(JSON.stringify(d)) as DockState
    expect(parseDock(legacy)).toEqual(d)
  })

  it('fixados inválidos são descartados: painel da própria tela, nomes desconhecidos, repetidos e tela inexistente', () => {
    const state = parseDock({
      ...JSON.parse(JSON.stringify(defaultDock())),
      pinned: { files: ['files.list', 'changes.diff', 'changes.diff', 'nada'], nope: ['tags'], history: 'x', compare: ['changes.diff'] }
    })
    expect(state.pinned).toEqual({ files: ['changes.diff'], compare: ['changes.diff'] })
  })

  it('o arranjo com fixados sobrevive a salvar e ler de novo', () => {
    const state = toggleScreenIn(revealIn(defaultDock(), 'changes.diff', 'files'), 'branches', 'history')
    expect(parseDock(JSON.parse(JSON.stringify(state)))).toEqual(state)
  })
})

describe('tamanhos das divisões por tela', () => {
  const weightsOf = (tree: ShownNode | null) => (tree?.kind === 'split' ? tree.children.map((c) => c.weight) : null)

  it('redimensionar numa tela não muda a árvore nem as outras telas', () => {
    const d = defaultDock()
    const next = setSizes(d, 'd1', [1, 3], 'changes')
    expect(next.root).toEqual(d.root)
    expect(next.screenSizes).toEqual({ changes: { d1: [1, 3] } })
    expect(weightsOf(shownTree(next, allShown, 'changes'))).toEqual([1, 3])
    expect(weightsOf(shownTree(next, allShown, 'history'))).toEqual([0.17, 0.83])
    expect(weightsOf(shownTree(next, allShown))).toEqual([0.17, 0.83])
  })

  it('sem tela, setSizes continua mudando o tamanho padrão da árvore', () => {
    const next = setSizes(defaultDock(), 'd1', [1, 3])
    expect(next.screenSizes).toEqual({})
    expect(weightsOf(shownTree(next, allShown, 'files'))).toEqual([1, 3])
  })

  it('tamanhos inválidos são recusados, com a mesma tela', () => {
    const d = defaultDock()
    expect(setSizes(d, 'd1', [1], 'history')).toBe(d)
    expect(setSizes(d, 'd1', [1, -2], 'history')).toBe(d)
    expect(setSizes(d, 'nao-existe', [1, 1], 'history')).toBe(d)
  })

  it('uma tela sem tamanho próprio usa os padrões da árvore', () => {
    expect(weightsOf(shownTree(defaultDock(), allShown, 'files'))).toEqual([0.17, 0.83])
  })

  it('um tamanho que não casa com o número de filhos da divisão é ignorado', () => {
    const d = { ...defaultDock(), screenSizes: { files: { d1: [1, 2, 3] } } }
    expect(weightsOf(shownTree(d, allShown, 'files'))).toEqual([0.17, 0.83])
  })

  it('a cópia do arranjo não divide as listas de tamanhos com o original', () => {
    const a = setSizes(defaultDock(), 'd1', [1, 3], 'files')
    const b = cloneDock(a)
    b.screenSizes.files!.d1![0] = 9
    expect(a.screenSizes.files!.d1).toEqual([1, 3])
  })

  it('ao carregar, tira tamanhos de telas e divisões desconhecidas, e de divisões com outro número de filhos', () => {
    const state = parseDock({
      ...JSON.parse(JSON.stringify(defaultDock())),
      screenSizes: {
        history: { d1: [1, 2], nope: [1, 1], d0: [1, 1, 1] },
        files: { d1: [1, -1], d2: ['x', 1] },
        nope: { d1: [1, 1] }
      }
    })
    expect(state.screenSizes).toEqual({ history: { d1: [1, 2] } })
  })

  it('layout salvo antes dos tamanhos por tela é lido com `screenSizes` vazio', () => {
    const { screenSizes: _sizes, ...legacy } = JSON.parse(JSON.stringify(defaultDock())) as DockState
    expect(parseDock(legacy).screenSizes).toEqual({})
  })

  it('os tamanhos por tela sobrevivem a salvar e ler de novo', () => {
    const state = setSizes(setSizes(defaultDock(), 'd1', [1, 3], 'files'), 'd2', [2, 1], 'history')
    expect(parseDock(JSON.parse(JSON.stringify(state)))).toEqual(state)
  })

  it('ao mudar a estrutura, tamanhos de divisões que sumiram são descartados', () => {
    // Tirar o Log do git do rodapé faz a divisão d2 sumir (sobra só um filho).
    const withSizes = setSizes(defaultDock(), 'd2', [1, 2], 'history')
    const moved = moveView(withSizes, 'gitlog', { kind: 'tabs', group: 'g-main' })
    expect(groupsOf(moved.root).some((g) => g.id === 'g-log')).toBe(false)
    expect(moved.screenSizes).toEqual({})
  })
})

describe('effectiveDir', () => {
  it('empilha as divisões em linha só abaixo da largura de empilhamento', () => {
    expect(effectiveDir('row', STACK_WIDTH - 1)).toBe('column')
    expect(effectiveDir('row', STACK_WIDTH)).toBe('row')
    expect(effectiveDir('row', 600)).toBe('column')
  })

  it('mantém colunas e larguras ainda não medidas', () => {
    expect(effectiveDir('column', 600)).toBe('column')
    expect(effectiveDir('column', 1440)).toBe('column')
    expect(effectiveDir('row', null)).toBe('row')
  })

  it('não altera o arranjo guardado: voltar para uma janela larga restaura a linha', () => {
    const state = defaultDock()
    const before = JSON.stringify(state)
    expect(effectiveDir('row', 500)).toBe('column')
    expect(effectiveDir('row', 1400)).toBe('row')
    expect(JSON.stringify(state)).toBe(before)
  })
})
