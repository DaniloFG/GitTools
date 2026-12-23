import { createElement, Suspense, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { screenAhead } from '../../src/renderer/src/lazyAhead'

interface Props {
  label: string
}

/** Componente de mentira: a tela real que o pedaço devolveria. */
const Fake: ComponentType<Props> = (props) => createElement('p', null, props.label)

/** Desenha dentro de um Suspense com reserva, para que um `lazy` pendente apareça como "reserva" no HTML. */
const render = (Screen: ComponentType<Props>) =>
  renderToStaticMarkup(createElement(Suspense, { fallback: createElement('i', null, 'reserva') }, createElement(Screen, { label: 'x' })))

describe('screenAhead', () => {
  it('antes do preload mostra a reserva do Suspense', () => {
    const { Screen } = screenAhead<ComponentType<Props>>(() => Promise.resolve(Fake))
    expect(render(Screen)).toBe('<i>reserva</i>')
  })

  it('depois de await preload() desenha o conteúdo com as props, de forma síncrona', async () => {
    const { Screen, preload } = screenAhead<ComponentType<Props>>(() => Promise.resolve(Fake))
    await preload()
    expect(render(Screen)).toBe('<p>x</p>')
  })

  it('dois preload() depois de pronto não chamam load de novo', async () => {
    const load = vi.fn(() => Promise.resolve(Fake))
    const { preload } = screenAhead<ComponentType<Props>>(load)
    await preload()
    await preload()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('preload de um load que falha não rejeita, e a tentativa seguinte funciona', async () => {
    let falhou = false
    const load = vi.fn(() => {
      if (!falhou) {
        falhou = true
        return Promise.reject(new Error('rede'))
      }
      return Promise.resolve(Fake)
    })
    const { Screen, preload } = screenAhead<ComponentType<Props>>(load)
    await expect(preload()).resolves.toBeUndefined()
    // Depois da falha a reserva continua; a próxima tentativa refaz o pedido e desenha a tela.
    expect(render(Screen)).toBe('<i>reserva</i>')
    await preload()
    expect(load).toHaveBeenCalledTimes(2)
    expect(render(Screen)).toBe('<p>x</p>')
  })
})
