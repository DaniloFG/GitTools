// O que fazer quando se pede o checkout de uma ref, decidido só com as branches já lidas (sem React e sem git).
import type { BranchInfo } from '../../shared/types'

export type CheckoutPlan =
  /** Troca direto para `target`, sem perguntar nada. */
  | { kind: 'checkout'; target: string }
  /** A local está à frente da remota: troca e avisa (não há o que puxar). */
  | { kind: 'ahead'; local: string; ahead: number }
  /** A local está atrás ou divergiu: perguntar se atualiza. `current`: ela já é a branch atual. */
  | { kind: 'ask'; local: string; current: boolean; mode: 'ff' | 'merge'; ahead: number; behind: number }
  /** A local não acompanha a remota clicada e os commits diferem: falta contar, de `from` (local) a `to` (remota). */
  | { kind: 'count'; local: string; current: boolean; from: string; to: string }

/** `ref` é o nome curto de uma branch, um sha ou uma tag. */
export function planCheckout(branches: readonly BranchInfo[], ref: string): CheckoutPlan {
  // Nome curto ambíguo (existe local chamada "origin/x") vem com outro prefixo: aí o checkout é direto.
  const remote = branches.find((b) => b.remote && b.name === ref && b.fullRef === `refs/remotes/${ref}`)
  if (!remote?.remote) return { kind: 'checkout', target: ref }
  const short = ref.slice(remote.remote.length + 1)
  const local = branches.find((b) => b.fullRef === `refs/heads/${short}`)
  // Sem local, o checkout da remota cria uma que a acompanha.
  if (!local) return { kind: 'checkout', target: ref }
  if (local.sha === remote.sha) return { kind: 'checkout', target: short }
  const pending = { kind: 'count', local: short, current: local.current, from: local.fullRef, to: remote.fullRef } as const
  // Acompanhando a própria remota clicada, as contagens já vieram na leitura das branches.
  return local.upstream === ref ? planFromCounts(pending, local) : pending
}

/** Transforma as contagens (`ahead`: só na local; `behind`: só na remota) na decisão. */
export function planFromCounts(
  pending: Extract<CheckoutPlan, { kind: 'count' }>,
  { ahead, behind }: { ahead: number; behind: number }
): CheckoutPlan {
  const { local, current } = pending
  if (behind > 0) return { kind: 'ask', local, current, mode: ahead > 0 ? 'merge' : 'ff', ahead, behind }
  return ahead > 0 ? { kind: 'ahead', local, ahead } : { kind: 'checkout', target: local }
}
