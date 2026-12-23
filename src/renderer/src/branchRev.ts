// O nome de uma branch (`x`) não serve como revisão quando há uma tag de mesmo nome: `merge x`, `log x` e `diff x`
// atingiriam a tag. Quem passa um nome ao git como revisão converte aqui; rótulos e estado continuam com o nome.
import type { BranchInfo } from '../../shared/types'

/** Devolve a conversão de nome de branch em revisão. O que não é branch ambígua (sha, tag, `HEAD`) sai como entrou. */
export function revsOf(branches: readonly BranchInfo[]): (name: string) => string {
  const revs = new Map<string, string>()
  for (const branch of branches) if (branch.rev !== undefined) revs.set(branch.name, branch.rev)
  return (name) => revs.get(name) ?? name
}
