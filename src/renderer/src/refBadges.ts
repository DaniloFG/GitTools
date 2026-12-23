// Agrupa as etiquetas de um commit: a branch local e as remotas que apontam para o mesmo commit viram um rótulo só.
// Sem React e sem git: decide só com as branches que já foram lidas (o `Map` da lista de branches).
import type { BranchInfo } from '../../shared/types'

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

/** HEAD destacado ou a branch atual: nunca some da linha, mesmo com o teto cheio. */
const fixo = (ref: string) => ref === 'HEAD' || ref.startsWith('HEAD -> ')

/**
 * Corta a linha no teto de etiquetas. Os fixos entram sempre e ocupam vagas; as que sobram vão aos primeiros
 * itens, na ordem. Grupo com mais de MAX_REMOTES remotas fica com as primeiras e as outras são escondidas.
 * `hidden` conta refs (não itens), e `names` são os nomes escondidos para a dica. Linear, sem mutar a entrada.
 */
export function limitRefs(items: readonly RefItem[]): { visible: RefItem[]; hidden: number; names: string[] } {
  let vagas = MAX_ITEMS
  for (const item of items) if (fixo(item.ref)) vagas--
  const visible: RefItem[] = []
  const names: string[] = []
  let hidden = 0
  // O nome só entra na dica até o teto; o que sobra vira a linha "e mais N" no desenho.
  const esconde = (nome: string) => {
    hidden++
    if (names.length < MAX_NAMES) names.push(nome)
  }
  for (const item of items) {
    const remotes = item.remotes ?? []
    let mostra = fixo(item.ref)
    if (!mostra && vagas > 0) {
      vagas--
      mostra = true
    }
    if (!mostra) {
      // Tag sai como na etiqueta (`⌂ v1`); remota, com o nome completo (`origin/main`).
      esconde(item.ref.startsWith('tag: ') ? `⌂ ${item.ref.slice(5)}` : item.ref)
      for (const s of remotes) esconde(s.name)
      continue
    }
    if (remotes.length <= MAX_REMOTES) {
      visible.push(item)
      continue
    }
    visible.push({ ref: item.ref, remotes: remotes.slice(0, MAX_REMOTES) })
    for (const s of remotes.slice(MAX_REMOTES)) esconde(s.name)
  }
  return { visible, hidden, names }
}
