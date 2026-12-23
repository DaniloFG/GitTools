// Etiquetas agrupadas no History (#287): a branch local e as remotas do mesmo commit viram um rótulo só. Cada caso
// fica numa linha própria: main no topo (origin e upstream), feature/x com a remota de mesmo nome, uma local com tag e
// sem remota, e uma só remota. O remoto é conferido com `git ls-remote`; as esperas são por condição, nunca por tempo.
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Sha curto, como a linha mostra (`shortSha`). */
const curto = (sha) => sha.slice(0, 7)

/**
 * Etiquetas da linha do commit, na ordem em que a tela as desenha. Roda na página. Etiqueta solta vem com o texto, se
 * é a atual e a dica; um grupo vem como `{ grupo: [segmentos] }`, com o mesmo formato por segmento.
 */
function etiquetas(sha7) {
  const linha = [...document.querySelectorAll('.commit-row')].find((r) => r.querySelector('.commit-sha')?.textContent?.trim() === sha7)
  if (!linha) return null
  const segmento = (el) => ({ texto: el.textContent.trim(), atual: el.classList.contains('ref-current'), dica: el.title })
  return [...linha.querySelector('.commit-main').children]
    .filter((el) => el.matches('.ref, .ref-group'))
    .map((el) => (el.classList.contains('ref-group') ? { grupo: [...el.children].map(segmento) } : segmento(el)))
}

export default {
  id: 'history-refs-agrupadas',
  tela: 'History',
  area: 'historico',
  orcamento: { ms: 15000, nos: 5000, erros: 0, git: 0 },
  escreve: true,
  async passos(app, expect) {
    let bare = ''
    const { ids } = await app.repoNovo({
      wip: false,
      nome: 'refs-agrupadas-e2e',
      // `demo` é o `ids` do repositório de exemplo; chega aqui antes de o `repoNovo` devolvê-lo.
      async preparar({ dir, ids: demo }) {
        // Os remotos bare ficam ao lado do repositório, dentro da pasta temporária que o runner apaga ao fim.
        bare = join(dirname(dir), 'origin.git')
        const upstream = join(dirname(dir), 'upstream.git')
        for (const caminho of [bare, upstream]) {
          await mkdir(caminho, { recursive: true })
          await execFileAsync('git', ['init', '-q', '--bare', caminho])
        }
        await app.git('remote', 'add', 'origin', bare)
        await app.git('remote', 'add', 'upstream', upstream)
        await app.git('push', '-q', '-u', 'origin', 'main')
        await app.git('push', '-q', 'upstream', 'main')
        await app.git('remote', 'set-head', 'origin', 'main')
        // feature/x: local e remota com o mesmo nome, num commit que não é o topo.
        await app.git('branch', 'feature/x', demo.discount)
        await app.git('push', '-q', '-u', 'origin', 'feature/x')
        // so-local e a tag no mesmo commit, sem remota.
        await app.git('branch', 'so-local', demo.loginForm)
        await app.git('tag', 'v-grupo', demo.loginForm)
        // so-remota: a remota fica e a local some.
        await app.git('branch', 'so-remota', demo.loginValidate)
        await app.git('push', '-q', 'origin', 'so-remota')
        await app.git('branch', '-D', 'so-remota')
      }
    })

    const linhaDe = (sha) => app.page.locator('.commit-row').filter({ has: app.page.locator('.commit-sha', { hasText: curto(sha) }) })
    const menuTem = (texto) => app.page.locator('.context-menu button', { hasText: texto })
    const fechaMenu = async () => {
      await app.page.keyboard.press('Escape')
      await app.page.locator('.context-menu').waitFor({ state: 'detached' })
    }

    await app.aba('History')
    await expect.visivel('.commit-row', 5)
    // Os dois grupos (main e feature/x) aparecem depois que a lista carrega.
    await expect.visivel('.ref-group', 2)

    // (a) main no topo: a local atual e as duas remotas num grupo só; ref-current só no segmento local; nada solto.
    const topo = await app.page.evaluate(etiquetas, curto(ids.merge))
    expect.verdadeiro(topo, 'linha do merge (topo do histórico)')
    const grupoMain = topo.filter((x) => x.grupo)
    expect.igual(grupoMain.length, 1, 'grupos na linha de main')
    // A ordem dos remotos é a que o git entrega em %D (regra da issue), não a alfabética: o esperado sai do próprio git.
    const decorados = (await app.git('log', '-1', '--format=%D', 'main')).trim().split(', ')
    const remotos = decorados.filter((r) => r === 'origin/main' || r === 'upstream/main').map((r) => r.slice(0, -'/main'.length))
    expect.igual(remotos.length, 2, 'remotas de main no %D do git (origin e upstream)')
    expect.igual(grupoMain[0].grupo.map((s) => s.texto), ['✓ main', ...remotos], 'segmentos de main')
    expect.igual(grupoMain[0].grupo.map((s) => s.atual), [true, false, false], 'ref-current só no segmento local')
    expect.igual(topo.filter((x) => !x.grupo), [], 'etiquetas soltas na linha de main (origin/main e origin/HEAD somem)')
    // (d) a dica do segmento remoto mostra o nome completo na primeira linha.
    const origem = grupoMain[0].grupo.find((s) => s.texto === 'origin')
    expect.verdadeiro(origem && origem.dica.startsWith('origin/main'), `dica do segmento origin: ${origem?.dica}`)

    // (b) feature/x e origin/feature/x agrupam: o nome da local e o segmento remoto.
    const feature = await app.page.evaluate(etiquetas, curto(ids.discount))
    expect.verdadeiro(feature, 'linha de feature/x')
    expect.igual(feature.filter((x) => x.grupo).map((x) => x.grupo.map((s) => s.texto)), [['feature/x', 'origin']], 'grupo de feature/x')
    expect.igual(feature.filter((x) => !x.grupo), [], 'etiquetas soltas na linha de feature/x')

    // (c) local sem remota e tag ficam soltas, como hoje; a tag nunca entra em grupo.
    const tag = await app.page.evaluate(etiquetas, curto(ids.loginForm))
    expect.verdadeiro(tag, 'linha da tag')
    expect.igual(tag.map((x) => x.texto).sort(), ['so-local', '⌂ v-grupo'], 'local sem remota e tag, soltas')
    // (c) remota sem local aparece solta, com o nome completo.
    const so = await app.page.evaluate(etiquetas, curto(ids.loginValidate))
    expect.verdadeiro(so, 'linha da remota só')
    expect.igual(so.map((x) => x.texto), ['origin/so-remota'], 'remota sem local, solta com o nome completo')

    // (e) botão direito: o segmento local não oferece apagar a remota; o remoto oferece.
    const segLocal = linhaDe(ids.discount).locator('.ref-group > .ref').nth(0)
    const segRemoto = linhaDe(ids.discount).locator('.ref-group > .ref').nth(1)
    await segLocal.click({ button: 'right' })
    await app.page.locator('.context-menu').waitFor()
    expect.igual(await menuTem('Delete remote branch').count(), 0, 'item de apagar remota no segmento local')
    await fechaMenu()
    await segRemoto.click({ button: 'right' })
    await app.page.locator('.context-menu').waitFor()
    expect.igual(await menuTem('Delete remote branch').count(), 1, 'item de apagar remota no segmento remoto')
    await fechaMenu()

    // (f) o menu da linha do commit continua oferecendo o checkout da local e o da remota.
    await linhaDe(ids.discount).locator('.commit-subject').click({ button: 'right' })
    await app.page.locator('.context-menu').waitFor()
    expect.igual(await menuTem('Checkout feature/x').count(), 1, 'checkout da local na linha do commit')
    expect.igual(await menuTem('Checkout origin/feature/x').count(), 1, 'checkout da remota na linha do commit')
    await fechaMenu()

    // (g) confirmar apaga a remota: o git confere, a local continua e a linha fica só com a etiqueta da local.
    await segRemoto.click({ button: 'right' })
    await menuTem('Delete remote branch').click()
    await app.page.locator('.modal').waitFor()
    await app.page.locator('.modal .modal-footer button', { hasText: 'Yes, delete' }).click()
    await app.page.locator('.modal').waitFor({ state: 'detached' })
    // O modal fecha antes de o git terminar o apagamento: a linha sem grupo é a espera que garante que ele terminou.
    const depois = await expect.ate(async () => {
      const etiq = await app.page.evaluate(etiquetas, curto(ids.discount))
      return etiq && etiq.every((x) => !x.grupo) ? etiq : null
    }, 'linha de feature/x sem grupo depois de apagar a remota')
    expect.igual(depois.map((x) => x.texto), ['feature/x'], 'linha de feature/x só com a local')
    const remotas = (await execFileAsync('git', ['ls-remote', '--heads', bare], { encoding: 'utf8' })).stdout
    expect.verdadeiro(remotas.includes('refs/heads/main'), 'main deveria continuar no remoto')
    expect.verdadeiro(!remotas.includes('refs/heads/feature/x'), 'feature/x ainda existe no remoto depois de apagar')
    expect.verdadeiro((await app.git('branch', '--list', 'feature/x')).includes('feature/x'), 'a branch local feature/x sumiu')
  }
}
