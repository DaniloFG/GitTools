// Agrupa as etiquetas de um commit: a branch local e as remotas que apontam para o mesmo commit viram um rótulo só.
// Sem React e sem git: decide só com as branches que já foram lidas (o `Map` da lista de branches).
import type { BranchInfo } from '../../shared/types'
import { refName } from './graph'

/** Um segmento remoto do grupo. `name` é o nome completo da branch remota (`origin/main`); `label` é o que aparece. */
export interface RefSegment {
  name: string
  label: string
}

/** Uma etiqueta do commit. `ref` é a string crua do git (com `HEAD -> ` ou `tag: `); `remotes` só existe em grupo. */
export interface RefItem {
  ref: string
  remotes?: RefSegment[]
}

/**
 * Junta cada branch local às remotas do mesmo commit. A remota vai com a local de mesmo nome (`origin/main` com `main`);
 * sem ela, com a primeira local cujo upstream é essa remota (`dev` acompanha `origin/develop`). Cada remota entra em no
 * máximo um grupo. Linear: só `Map` e `Set`, sem `find` nem `includes` sobre as branches.
 */
export function groupRefs(refs: readonly string[], branches: ReadonlyMap<string, BranchInfo>): RefItem[] {
  if (refs.length < 2) return refs.map((ref) => ({ ref }))
  // Passada 1: as locais do commit (pelo nome, sem `HEAD -> `) e, por upstream, a primeira local que a acompanha.
  // Os dois mapas guardam a ref crua, que é a chave do grupo na saída.
  const locais = new Map<string, string>()
  const porUpstream = new Map<string, string>()
  for (const ref of refs) {
    if (ref === 'HEAD' || ref.startsWith('tag: ')) continue
    const nome = ref.startsWith('HEAD -> ') ? ref.slice(8) : ref
    const branch = branches.get(nome)
    if (!branch || branch.remote !== null) continue
    locais.set(nome, ref)
    if (branch.upstream !== null && !porUpstream.has(branch.upstream)) porUpstream.set(branch.upstream, ref)
  }
  if (locais.size === 0) return refs.map((ref) => ({ ref }))

  // Passada 2: cada remota vai para a sua local; sem dona, fica solta. O nome curto sai pelo tamanho do remoto. Remoto
  // com barra (`my/remote`) só agrupa pelo upstream: a leitura de `remote` traz só a primeira parte do nome.
  const grupos = new Map<string, RefSegment[]>()
  const agrupadas = new Set<string>()
  const remotosUsados = new Set<string>()
  for (const ref of refs) {
    const branch = branches.get(ref)
    if (!branch || branch.remote === null) continue
    const porNome = locais.get(ref.slice(branch.remote.length + 1))
    const dona = porNome ?? porUpstream.get(ref)
    if (dona === undefined) continue
    const segmento: RefSegment = { name: ref, label: porNome === undefined ? ref : branch.remote }
    const lista = grupos.get(dona)
    if (lista) lista.push(segmento)
    else grupos.set(dona, [segmento])
    agrupadas.add(ref)
    remotosUsados.add(branch.remote)
  }
  if (grupos.size === 0) return refs.map((ref) => ({ ref }))

  // Saída na ordem das refs: o grupo ocupa o lugar da local, e as remotas agrupadas saem da lista.
  const saida: RefItem[] = []
  for (const ref of refs) {
    if (agrupadas.has(ref)) continue
    // `<remoto>/HEAD` é ponteiro redundante quando o remoto já aparece num grupo da linha; sem grupo, fica.
    if (ref.endsWith('/HEAD') && !branches.has(ref) && remotosUsados.has(ref.slice(0, -5))) continue
    const remotes = grupos.get(ref)
    saida.push(remotes ? { ref, remotes } : { ref })
  }
  return saida
}

/** Etiquetas visíveis por linha; um grupo (local com remotas) conta como uma. Com 3, o `+N` era cortado (medido na janela 1440). */
export const MAX_ITEMS = 2
/** Segmentos remotos mostrados por grupo; os demais viram contagem no `+N`. */
export const MAX_REMOTES = 2
/** Nomes listados na dica do `+N`; além deles, a dica diz só quantos faltam. */
export const MAX_NAMES = 20

/** HEAD destacado ou a branch atual: sempre fica, mesmo com o teto cheio. */
const fixo = (ref: string) => ref === 'HEAD' || ref.startsWith('HEAD -> ')

/** Peso da upstream e dos fixos: menor que qualquer outro, então nunca é cortado. */
const PRIMEIRO = -1e9

/** Os `max` de menor peso, na ordem da lista (empate: a ordem do git). Sem corte, a lista copiada. Só ordena quando corta. */
function corta<T>(xs: readonly T[], max: number, peso: (x: T) => number): T[] {
  if (xs.length <= max) return [...xs]
  const pesos = xs.map(peso)
  const ordem = xs.map((_, i) => i).sort((a, b) => pesos[a] - pesos[b])
  const fica = new Set(ordem.slice(0, max))
  return xs.filter((_, i) => fica.has(i))
}

/** Tag sai como na etiqueta (`⌂ v1`); o resto, como está (remota, com o nome completo). */
const nomeDe = (ref: string) => (ref.startsWith('tag: ') ? `⌂ ${ref.slice(5)}` : ref)

/**
 * Corta a linha no teto. Peso menor fica: quem casa com mais termos da pesquisa primeiro; no empate, local (0),
 * remota ou desconhecida (1), tag (2). Fixos e a upstream da local acompanhada ficam sempre. `hidden` conta refs
 * (não itens); `names` é a dica do `+N`, na ordem da linha. Sem corte, nem a pesquisa nem o mapa são lidos.
 */
export function limitRefs(items: readonly RefItem[], branches: ReadonlyMap<string, BranchInfo>, query = ''): { visible: RefItem[]; hidden: number; names: string[] } {
  if (items.length <= MAX_ITEMS && items.every((item) => (item.remotes?.length ?? 0) <= MAX_REMOTES)) return { visible: [...items], hidden: 0, names: [] }
  const termos = query.toLowerCase().split(/\s+/).filter(Boolean)
  const pesoDe = (ref: string) => {
    const nome = refName(ref).toLowerCase()
    const casa = termos.filter((t) => nome.includes(t)).length
    // Tag nunca é procurada no mapa: o nome dela não é de branch.
    const tipo = ref.startsWith('tag: ') ? 2 : branches.get(ref)?.remote === null ? 0 : 1
    return tipo - casa * 3
  }
  // O grupo vale pelo melhor entre a local e as remotas.
  const pesoItem = (item: RefItem) => (fixo(item.ref) ? PRIMEIRO : (item.remotes ?? []).reduce((menor, s) => Math.min(menor, pesoDe(s.name)), pesoDe(item.ref)))
  const mantidos = new Set(corta(items, MAX_ITEMS, pesoItem))
  const visible: RefItem[] = []
  const escondidos: { nome: string; peso: number }[] = []
  const esconde = (ref: string) => escondidos.push({ nome: nomeDe(ref), peso: pesoDe(ref) })
  for (const item of items) {
    const remotes = item.remotes ?? []
    if (!mantidos.has(item)) {
      esconde(item.ref)
      for (const s of remotes) esconde(s.name)
      continue
    }
    if (remotes.length <= MAX_REMOTES) {
      visible.push(item)
      continue
    }
    // A upstream da local acompanhada entra sempre; a outra vaga vai a quem casa com mais, depois à ordem do git.
    const acompanhada = branches.get(refName(item.ref))?.upstream
    const ficam = corta(remotes, MAX_REMOTES, (s) => (s.name === acompanhada ? PRIMEIRO : pesoDe(s.name)))
    const fica = new Set(ficam)
    visible.push({ ref: item.ref, remotes: ficam })
    for (const s of remotes) if (!fica.has(s)) esconde(s.name)
  }
  return { visible, hidden: escondidos.length, names: corta(escondidos, MAX_NAMES, (e) => e.peso).map((e) => e.nome) }
}
