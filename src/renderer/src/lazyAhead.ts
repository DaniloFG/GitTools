import { createElement, useEffect, useState, type ComponentType } from 'react'

/** Tela que pode ser baixada antes de aparecer: `Screen` é o componente, `preload` baixa o pedaço sem desenhar nada. */
export interface AheadScreen<C> {
  Screen: C
  /** Não rejeita: um erro fica para a abertura, e a próxima chamada refaz o pedido. */
  preload(): Promise<void>
}

/**
 * Tela num pedaço que talvez já tenha chegado. Se chegou (pelo `preload` ou por uma abertura anterior), o componente
 * real é desenhado na primeira renderização. Se não chegou, a tela desenha nada e pede o pedaço num efeito; quando
 * ele chega, ela aparece.
 *
 * Não há `lazy` nem Suspense: o React pode segurar a troca por até 300 ms (limite entre reservas) mesmo com o arquivo
 * já baixado, e a reserva de um Suspense ocupa o lugar da tela. Sem Suspense, uma falha ao carregar não passa pelo
 * React como erro de desenho: ela fica como rejeição não tratada, que `useUnhandledErrors` mostra aos poucos e agrupa,
 * e a interface continua de pé. Cada montagem tenta de novo, porque a tentativa falha é zerada.
 */
export function screenAhead<C extends ComponentType<any>>(load: () => Promise<C>): AheadScreen<C> {
  let ready: C | null = null
  // Uma tentativa por vez: o preload e a abertura compartilham o mesmo pedido. Erro libera a próxima tentativa.
  let attempt: Promise<C> | null = null
  const fetchOnce = (): Promise<C> => {
    if (attempt === null) {
      attempt = load().then(
        (component) => {
          ready = component
          return component
        },
        (erro: unknown) => {
          attempt = null
          throw erro
        }
      )
    }
    return attempt
  }

  /** O componente real é guardado no estado: uma função não pode ser passada a `setState` direto (seria tratada como atualização). */
  function Screen(props: object) {
    const [Loaded, setLoaded] = useState<C | null>(() => ready)
    useEffect(() => {
      if (Loaded !== null) return
      let cancelled = false
      // Sem `catch`: a falha vira rejeição não tratada, e o aviso dela fica com `useUnhandledErrors`.
      fetchOnce().then((component) => {
        if (!cancelled) setLoaded(() => component)
      })
      return () => {
        cancelled = true
      }
    }, [Loaded])
    return Loaded === null ? null : createElement(Loaded, props)
  }

  return {
    // O componente é do tipo `C` para quem usa; a função acima só recebe as props e repassa.
    Screen: Screen as C,
    preload: () => fetchOnce().then(() => undefined, () => undefined)
  }
}
