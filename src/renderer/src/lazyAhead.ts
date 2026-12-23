import { createElement, lazy, useState, type ComponentType } from 'react'

/** Tela que pode ser baixada antes de aparecer: `Screen` é o componente, `preload` baixa o pedaço sem desenhar nada. */
export interface AheadScreen<C> {
  Screen: C
  /** Não rejeita: um erro fica para a abertura, e a próxima chamada refaz o pedido. */
  preload(): Promise<void>
}

/**
 * Tela num pedaço que talvez já tenha chegado. Se chegou (pelo `preload` ou pela primeira abertura), o componente
 * real é desenhado na hora, sem `lazy`: o `lazy` mostraria a reserva mesmo com o arquivo baixado, e o React pode
 * segurar a troca por até 300 ms (limite entre reservas). Se não chegou, o `lazy` mostra a reserva do Suspense de
 * quem usa.
 */
export function screenAhead<C extends ComponentType<any>>(load: () => Promise<C>): AheadScreen<C> {
  let ready: C | null = null
  // Uma tentativa por vez: o preload e a abertura compartilham o mesmo pedido. Erro libera a próxima tentativa.
  let attempt: Promise<C> | null = null
  const fetchOnce = (): Promise<C> => {
    if (attempt === null) {
      // `new Promise` transforma um `load` que lança na hora em rejeição, sem derrubar quem chamou.
      attempt = new Promise<C>((resolver) => resolver(load())).then(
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
  const Lazy = lazy(() => fetchOnce().then((component) => ({ default: component })))

  /** A escolha é fixada na montagem: trocar depois remontaria a tela e perderia o estado dela. */
  function Screen(props: object) {
    const [Chosen] = useState<ComponentType<any>>(() => ready ?? Lazy)
    return createElement(Chosen, props)
  }

  return {
    // O componente é do tipo `C` para quem usa; a função acima só recebe as props e repassa.
    Screen: Screen as C,
    preload: () => fetchOnce().then(() => undefined, () => undefined)
  }
}
