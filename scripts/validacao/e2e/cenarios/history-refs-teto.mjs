// Teto de etiquetas no History (#293): um commit com muitas branches mostra no máximo três etiquetas (um grupo local com
// remotas conta como uma), no máximo dois segmentos remotos por grupo, e o resto vira um `+N` cuja dica lista até 20
// nomes. Cada caso tem o seu commit: (a) 200 branches num commit que não é o topo; (b) uma local com 30 remotas, num
// grupo só; (c) o topo, com a atual e cinco branches que vêm antes dela na ordem do git; (d) o menu do `+N` faz checkout
// de uma escondida, que passa a aparecer como atual; (e) HEAD destacado no commit de (a). Os refs entram de uma vez com
// `update-ref --stdin` (um processo, fora do backend, como o `app.git`); as esperas são por condição.
import { execFile } from 'node:child_process'

/** Sha curto, como a linha mostra (`shortSha`). */
const curto = (sha) => sha.slice(0, 7)
/** Branches do caso (a). Nomes de três dígitos: nenhum é prefixo de outro, então o `menuTem` não confunde dois. */
const TOTAL_RAMOS = 200
const ramo = (i) => `ramo-${String(i).padStart(3, '0')}`

/** Roda o git com uma entrada no stdin. Um processo só, fora do backend: não entra na conta de processos. */
function gitComEntrada(dir, args, entrada) {
  return new Promise((resolver, rejeitar) => {
    const filho = execFile('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (erro, stdout) => (erro ? rejeitar(erro) : resolver(stdout)))
    filho.stdin.end(entrada)
  })
}

/**
 * Estado da linha do commit no History, lido na página: as etiquetas (um grupo vem como `{ grupo: [segmentos] }`), a
 * atual, o HEAD, o `+N` com a dica e as medidas do teto (nós do `.commit-main`, e se o assunto e o `+N` cabem dentro
 * dele). Roda na página, então não usa nada de fora da função.
 */
function estadoLinha(sha7) {
  const linha = [...document.querySelectorAll('.commit-row')].find((r) => r.querySelector('.commit-sha')?.textContent?.trim() === sha7)
  const main = linha?.querySelector('.commit-main')
  if (!main) return null
  const area = main.getBoundingClientRect()
  const dentro = (el) => {
    const caixa = el.getBoundingClientRect()
    return caixa.width > 0 && caixa.left >= area.left && caixa.right <= area.right && caixa.top >= area.top && caixa.bottom <= area.bottom
  }
  const rotulos = [...main.children].filter((el) => el.matches('.ref, .ref-group') && !el.matches('.ref-more'))
  const mais = main.querySelector('.ref-more')
  const assunto = main.querySelector('.commit-subject')
  return {
    rotulos: rotulos.map((el) => (el.classList.contains('ref-group') ? { grupo: [...el.children].map((s) => s.textContent.trim()) } : el.textContent.trim())),
    atual: main.querySelector('.ref-current')?.textContent.trim() ?? null,
    head: main.querySelector('.ref-head') !== null,
    mais: mais ? mais.textContent.trim() : null,
    dica: mais ? mais.title.split('\n') : null,
    maisDentro: mais ? dentro(mais) : false,
    nos: main.querySelectorAll('*').length,
    assuntoVisivel: assunto ? assunto.getBoundingClientRect().width > 0 && assunto.getBoundingClientRect().right <= area.right : false
  }
}

export default {
  id: 'history-refs-teto',
  tela: 'History',
  area: 'historico',
  orcamento: { ms: 15000, nos: 5000, erros: 0, git: 0 },
  escreve: true,
  async passos(app, expect) {
    const { ids } = await app.repoNovo({
      wip: false,
      nome: 'refs-teto-e2e',
      async preparar({ dir, ids: demo }) {
        const entrada = []
        // (a) 200 branches no commit `discount`, que não é o topo.
        for (let i = 1; i <= TOTAL_RAMOS; i++) entrada.push(`create refs/heads/${ramo(i)} ${demo.discount}`)
        // (b) uma local e 30 remotas com o mesmo nome, todas no commit `count` (que não tem outra ref).
        entrada.push(`create refs/heads/solo ${demo.count}`)
        for (let i = 0; i < 30; i++) entrada.push(`create refs/remotes/r${String(i).padStart(2, '0')}/solo ${demo.count}`)
        // (c) cinco branches antes de `main` na ordem do git, no topo.
        for (let i = 1; i <= 5; i++) entrada.push(`create refs/heads/aaa${i} ${demo.merge}`)
        await gitComEntrada(dir, ['update-ref', '--stdin'], entrada.join('\n') + '\n')
      }
    })

    const linhaDe = (sha) => app.page.locator('.commit-row').filter({ has: app.page.locator('.commit-sha', { hasText: curto(sha) }) })
    const menuTem = (texto) => app.page.locator('.context-menu button', { hasText: texto })
    // Espera a linha ter o que o caso pede: a leitura roda na página e repete até chegar lá (espera por condição).
    const linhaCom = (sha, pronta, rotulo) =>
      expect.ate(async () => {
        const estado = await app.page.evaluate(estadoLinha, curto(sha))
        return estado && pronta(estado) ? estado : null
      }, rotulo)

    await app.aba('History')
    await expect.visivel('.commit-row', 5)

    // (a) 200 refs: três etiquetas, "+197", a dica com 20 nomes e "and 177 more", e a linha não estoura o assunto.
    const muitas = await linhaCom(ids.discount, (e) => e.mais !== null, 'linha do commit de 200 branches com +N')
    expect.igual(muitas.rotulos.length, 3, 'etiquetas visíveis (a)')
    expect.igual(muitas.mais, '+197', 'refs escondidas (a)')
    expect.igual(muitas.dica.length, 21, 'linhas da dica (a)')
    expect.igual(muitas.dica.at(-1), 'and 177 more', 'última linha da dica (a)')
    expect.verdadeiro(muitas.dica.slice(0, -1).every((n) => /^ramo-\d{3}$/.test(n)), `nomes da dica (a): ${muitas.dica}`)
    expect.verdadeiro(muitas.nos <= 12, `nós do commit-main (a): ${muitas.nos}, teto 12`)
    expect.verdadeiro(muitas.assuntoVisivel, 'assunto do commit visível ao lado das etiquetas (a)')
    expect.verdadeiro(muitas.maisDentro, 'caixa inteira do +N dentro do commit-main (a)')

    // (b) uma local e 30 remotas: um grupo só, com a local e duas remotas, e "+28"; a dica conta as outras 28.
    const remotas = await linhaCom(ids.count, (e) => e.mais !== null, 'linha do commit com 30 remotas e +N')
    expect.igual(remotas.rotulos.length, 1, 'etiquetas visíveis (b): um grupo só')
    expect.igual(remotas.rotulos[0].grupo.length, 3, 'segmentos do grupo (b)')
    expect.igual(remotas.rotulos[0].grupo[0], 'solo', 'a local vem primeiro no grupo (b)')
    expect.igual(remotas.mais, '+28', 'refs escondidas (b)')
    expect.igual(remotas.dica.at(-1), 'and 8 more', 'última linha da dica (b)')

    // (c) topo: a atual aparece mesmo com cinco branches antes dela na ordem do git. "✓ main", três etiquetas, "+3".
    const topo = await linhaCom(ids.merge, (e) => e.mais !== null, 'linha do topo com +N')
    expect.igual(topo.atual, '✓ main', 'branch atual visível no topo (c)')
    expect.igual(topo.rotulos.length, 3, 'etiquetas visíveis (c)')
    expect.igual(topo.mais, '+3', 'refs escondidas (c)')
    expect.igual(topo.dica.filter((n) => /^aaa\d$/.test(n)).length, 3, 'as três escondidas da dica são aaa (c)')

    // (d) o menu do +N tem o checkout de uma escondida; ao fazê-lo, ela vira a atual, e a linha segue com três e "+197".
    const escondida = muitas.dica[0]
    await linhaDe(ids.discount).locator('.ref-more').click({ button: 'right' })
    await app.page.locator('.context-menu').waitFor()
    expect.igual(await menuTem(`Checkout ${escondida}`).count(), 1, `checkout de ${escondida} no menu do +N (d)`)
    await menuTem(`Checkout ${escondida}`).click()
    await expect.ate(async () => ((await app.git('branch', '--show-current')).trim() === escondida ? true : null), `branch atual no git é ${escondida}`)
    const trocada = await linhaCom(ids.discount, (e) => e.atual === `✓ ${escondida}`, `linha com ${escondida} como atual`)
    expect.igual(trocada.rotulos.length, 3, 'etiquetas visíveis depois do checkout (d)')
    expect.igual(trocada.mais, '+197', 'refs escondidas depois do checkout (d)')

    // (e) HEAD destacado no mesmo commit, pelo item "Checkout this commit (detached HEAD)" (a atualização externa do
    // git não é conferida aqui). HEAD conta como uma ref: 200 branches + HEAD, três visíveis e "+198".
    await linhaDe(ids.discount).locator('.commit-subject').click({ button: 'right' })
    await app.page.locator('.context-menu').waitFor()
    await menuTem('Checkout this commit (detached HEAD)').click()
    await expect.ate(async () => ((await app.git('branch', '--show-current')).trim() === '' ? true : null), 'HEAD destacado no git')
    const destacada = await linhaCom(ids.discount, (e) => e.head && e.mais !== null, 'linha com HEAD destacado e +N')
    expect.verdadeiro(destacada.rotulos.includes('HEAD'), `HEAD visível na linha (e): ${destacada.rotulos}`)
    expect.igual(destacada.rotulos.length, 3, 'etiquetas visíveis com HEAD destacado (e)')
    expect.igual(destacada.mais, '+198', 'refs escondidas com HEAD destacado (e)')
  }
}
