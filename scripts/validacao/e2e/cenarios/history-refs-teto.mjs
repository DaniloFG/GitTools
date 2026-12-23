// Teto de etiquetas no History (#293, #302): um commit com muitas refs mostra no máximo duas etiquetas (um grupo local com
// remotas conta como uma), no máximo dois segmentos remotos por grupo, e o resto vira um `+N` cuja dica lista até 20
// nomes. A ordem das vagas: atual/HEAD, depois a ref que casa com a busca, depois locais, remotas e tags. Cada etiqueta é
// encurtada para o assunto do commit caber (no mínimo 59 px visíveis). Cada caso tem o seu commit: (a) 200 branches num
// commit que não é o topo; (b) uma local com 30 remotas, num grupo só, e a acompanhada (r05) entre as visíveis; (c) o
// topo, com a atual num grupo com duas remotas e cinco branches que vêm antes dela na ordem do git; (prioridade) uma
// local e duas tags: a local fica visível; (busca) a pesquisa põe a ref que casa na segunda vaga; (d) o menu do `+N` faz
// checkout de uma escondida, que passa a aparecer como atual; (e) HEAD destacado por fora no commit de (a); (f) quatro
// branches de nomes longos, que são encurtadas. Os refs entram de uma vez com `update-ref --stdin` (um processo, fora do
// backend, como o `app.git`); as esperas são por condição.
import { execFile } from 'node:child_process'

/** Sha curto, como a linha mostra (`shortSha`). */
const curto = (sha) => sha.slice(0, 7)
/** Branches do caso (a). Nomes de três dígitos: nenhum é prefixo de outro, então o `menuTem` não confunde dois. */
const TOTAL_RAMOS = 200
const ramo = (i) => `ramo-${String(i).padStart(3, '0')}`
/** Nomes longos do caso (f): cerca de 42 caracteres, para a etiqueta ser encurtada. */
const longo = (i) => `feature/etiqueta-com-nome-muito-comprido-${i}`
/** Largura mínima do assunto visível, em px. Abaixo disso a mensagem do commit não se lê. */
const LARGURA_MINIMA_ASSUNTO = 59

/** Roda o git com uma entrada no stdin (vazia por padrão). Um processo só, fora do backend: não entra na conta de processos. */
function gitComEntrada(dir, args, entrada = '') {
  return new Promise((resolver, rejeitar) => {
    const filho = execFile('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (erro, stdout) => (erro ? rejeitar(erro) : resolver(stdout)))
    filho.stdin.end(entrada)
  })
}

/**
 * Estado da linha do commit no History, lido na página: as etiquetas (um grupo vem como `{ grupo: [segmentos] }`), a
 * atual, o HEAD, o `+N` com a dica e as medidas do teto. Largura do assunto é a parte dele que cai dentro do
 * `.commit-main`; a etiqueta atual e o `+N` contam só se a caixa inteira estiver dentro. Roda na página, então não usa
 * nada de fora da função.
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
  const atual = main.querySelector('.ref-current')
  const assunto = main.querySelector('.commit-subject')
  const caixaAssunto = assunto?.getBoundingClientRect()
  return {
    rotulos: rotulos.map((el) => (el.classList.contains('ref-group') ? { grupo: [...el.children].map((s) => s.textContent.trim()) } : el.textContent.trim())),
    // Etiqueta simples: se foi encurtada (o conteúdo não cabe) e qual é a primeira linha da dica.
    detalhe: rotulos
      .filter((el) => !el.classList.contains('ref-group'))
      .map((el) => ({ texto: el.textContent.trim(), encurtada: el.scrollWidth > el.clientWidth, titulo: el.title.split('\n')[0] })),
    atual: atual?.textContent.trim() ?? null,
    atualTitulo: atual ? atual.title.split('\n')[0] : null,
    atualDentro: atual ? dentro(atual) : false,
    atualLargura: atual ? Math.round(atual.getBoundingClientRect().width) : 0,
    atualEncurtada: atual ? atual.scrollWidth > atual.clientWidth : null,
    head: main.querySelector('.ref-head') !== null,
    mais: mais ? mais.textContent.trim() : null,
    dica: mais ? mais.title.split('\n') : null,
    maisDentro: mais ? dentro(mais) : false,
    nos: main.querySelectorAll('*').length,
    assuntoLargura: caixaAssunto ? Math.round(Math.min(caixaAssunto.right, area.right) - Math.max(caixaAssunto.left, area.left)) : 0,
    assuntoDentro: caixaAssunto ? caixaAssunto.right <= area.right : false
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
        // (c) a atual com duas remotas (origin e upstream, no mesmo commit do topo) e cinco branches antes de `main` na
        // ordem do git: o grupo da atual não pode perder o nome.
        entrada.push(`create refs/remotes/origin/main ${demo.merge}`)
        entrada.push(`create refs/remotes/upstream/main ${demo.merge}`)
        for (let i = 1; i <= 5; i++) entrada.push(`create refs/heads/aaa${i} ${demo.merge}`)
        // (f) quatro branches de nomes longos no commit `loginSession`, que não tem outra ref.
        for (let i = 1; i <= 4; i++) entrada.push(`create refs/heads/${longo(i)} ${demo.loginSession}`)
        // (prioridade) uma local e duas tags no commit `loginValidate`, que não tem outra ref: a local vem antes das tags.
        entrada.push(`create refs/heads/zeta ${demo.loginValidate}`)
        entrada.push(`create refs/tags/v-alfa ${demo.loginValidate}`)
        entrada.push(`create refs/tags/v-beta ${demo.loginValidate}`)
        await gitComEntrada(dir, ['update-ref', '--stdin'], entrada.join('\n') + '\n')
        // (b) `solo` acompanha r05, que não é das duas primeiras remotas na ordem do git: a acompanhada tem de aparecer.
        // O remoto precisa de URL e de refspec para o git resolver o upstream; a URL é o próprio repositório (nada é buscado).
        await gitComEntrada(dir, ['config', 'remote.r05.url', dir])
        await gitComEntrada(dir, ['config', 'remote.r05.fetch', '+refs/heads/*:refs/remotes/r05/*'])
        await gitComEntrada(dir, ['config', 'branch.solo.remote', 'r05'])
        await gitComEntrada(dir, ['config', 'branch.solo.merge', 'refs/heads/solo'])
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
    // Conferência de todo caso: o assunto segue legível e o `+N` cabe inteiro na linha. A largura vai na falha.
    const cabe = (x, rotulo) => {
      expect.verdadeiro(x.assuntoLargura >= LARGURA_MINIMA_ASSUNTO, `${rotulo}: largura visível do assunto ${x.assuntoLargura} px, mínimo ${LARGURA_MINIMA_ASSUNTO}`)
      expect.verdadeiro(x.assuntoDentro, `${rotulo}: o assunto passa da borda do commit-main`)
      expect.verdadeiro(x.maisDentro, `${rotulo}: o +N não cabe inteiro no commit-main`)
    }

    await app.aba('History')
    await expect.visivel('.commit-row', 5)

    // (a) 200 refs: duas etiquetas, "+198", a dica com 20 nomes e "and 178 more", e a linha não estoura o assunto.
    const muitas = await linhaCom(ids.discount, (e) => e.mais !== null, 'linha do commit de 200 branches com +N')
    expect.igual(muitas.rotulos.length, 2, 'etiquetas visíveis (a)')
    expect.igual(muitas.mais, '+198', 'refs escondidas (a)')
    expect.igual(muitas.dica.length, 21, 'linhas da dica (a)')
    expect.igual(muitas.dica.at(-1), 'and 178 more', 'última linha da dica (a)')
    expect.verdadeiro(muitas.dica.slice(0, -1).every((n) => /^ramo-\d{3}$/.test(n)), `nomes da dica (a): ${muitas.dica}`)
    expect.verdadeiro(muitas.nos <= 12, `nós do commit-main (a): ${muitas.nos}, teto 12`)
    cabe(muitas, '(a)')

    // (b) uma local e 30 remotas: um grupo só, com a local e duas remotas, e "+28"; a dica conta as outras 28. A
    // acompanhada (r05) fica entre as duas visíveis.
    const remotas = await linhaCom(ids.count, (e) => e.mais !== null, 'linha do commit com 30 remotas e +N')
    expect.igual(remotas.rotulos.length, 1, 'etiquetas visíveis (b): um grupo só')
    expect.igual(remotas.rotulos[0].grupo.length, 3, 'segmentos do grupo (b)')
    expect.igual(remotas.rotulos[0].grupo[0], 'solo', 'a local vem primeiro no grupo (b)')
    expect.verdadeiro(remotas.rotulos[0].grupo.includes('r05'), `acompanhada r05 visível no grupo (b): ${remotas.rotulos[0].grupo}`)
    expect.igual(remotas.mais, '+28', 'refs escondidas (b)')
    expect.igual(remotas.dica.at(-1), 'and 8 more', 'última linha da dica (b)')
    cabe(remotas, '(b)')

    // (c) topo: 8 refs (main, origin, upstream e cinco aaa). A atual abre um grupo com as duas remotas: "✓ main | origin |
    // upstream"; a segunda etiqueta é uma aaa; "+4", e as quatro escondidas são aaa. A atual não pode ser encurtada, senão
    // o nome some da linha.
    const topo = await linhaCom(ids.merge, (e) => e.mais !== null, 'linha do topo com +N')
    expect.igual(topo.rotulos.length, 2, 'etiquetas visíveis (c): o grupo e uma aaa')
    expect.igual(topo.rotulos[0].grupo[0], '✓ main', 'a atual abre o grupo (c)')
    expect.igual(topo.rotulos[0].grupo.slice(1).sort(), ['origin', 'upstream'], 'remotas do grupo (c)')
    expect.verdadeiro(/^aaa\d$/.test(topo.rotulos[1]), `segunda etiqueta (c): ${topo.rotulos[1]}`)
    expect.igual(topo.atual, '✓ main', 'branch atual visível no topo (c)')
    expect.igual(topo.atualTitulo, 'main', 'dica da branch atual começa pelo nome completo (c)')
    expect.verdadeiro(topo.atualDentro && topo.atualLargura > 0, `caixa da branch atual dentro do commit-main (c): largura ${topo.atualLargura} px`)
    expect.verdadeiro(topo.atualEncurtada === false, `branch atual encurtada (c): scrollWidth ${topo.atualEncurtada ? '>' : '<='} clientWidth`)
    expect.igual(topo.mais, '+4', 'refs escondidas (c)')
    expect.igual(topo.dica.length, 4, 'linhas da dica (c)')
    expect.igual(topo.dica.filter((n) => /^aaa\d$/.test(n)).length, 4, 'as quatro escondidas da dica são aaa (c)')
    cabe(topo, '(c)')

    // (prioridade) uma local e duas tags: a local fica visível com uma das tags; "+1", e a dica é a outra tag, com `⌂ `.
    const prio = await linhaCom(ids.loginValidate, (e) => e.mais !== null, 'linha com zeta e duas tags, com +N')
    expect.igual(prio.rotulos.length, 2, 'etiquetas visíveis (prioridade)')
    expect.verdadeiro(prio.rotulos.includes('zeta'), `zeta visível (prioridade): ${prio.rotulos}`)
    expect.igual(prio.mais, '+1', 'refs escondidas (prioridade)')
    expect.igual(prio.dica.length, 1, 'linhas da dica (prioridade)')
    const tagVisivel = prio.rotulos.find((r) => typeof r === 'string' && r.startsWith('⌂ '))
    expect.igual([tagVisivel, prio.dica[0]].sort(), ['⌂ v-alfa', '⌂ v-beta'], 'uma tag visível e a outra na dica (prioridade)')
    cabe(prio, '(prioridade)')

    // (busca) a pesquisa põe a ref que casa na segunda vaga. Com a busca ativa, a lista mostra só o commit que casa.
    // Antes de (d), para o HEAD ainda estar em main. A volta da lista é esperada por condição.
    const linhasAntes = await app.page.locator('.commit-row').count()
    // Volta ao estado de (a): os mesmos rótulos e a mesma dica da linha, e o mesmo número de linhas da lista.
    const igualAoInicio = (e) => JSON.stringify(e.rotulos) === JSON.stringify(muitas.rotulos) && JSON.stringify(e.dica) === JSON.stringify(muitas.dica)
    await app.page.locator('#history-search').fill('ramo-150')
    const busca150 = await linhaCom(ids.discount, (e) => e.rotulos.includes('ramo-150'), 'linha de ramo-150 visível na busca')
    expect.igual(busca150.rotulos.length, 2, 'etiquetas visíveis na busca ramo-150')
    expect.igual(busca150.mais, '+198', 'refs escondidas na busca ramo-150')
    await app.page.locator('#history-search').fill('')
    await linhaCom(ids.discount, igualAoInicio, 'linha igual à de antes da busca ramo-150')
    await expect.pagina((n) => document.querySelectorAll('.commit-row').length === n, linhasAntes, 'lista com o mesmo número de linhas de antes da busca')

    // Termo `ramo-0`: casa com os refs do fim da ordem mostrada (sem busca, a dica de (a) começa por ramo-199...). A
    // conferência abaixo prova que, sem busca, a dica não é toda ramo-0; logo, se for toda ramo-0 com a busca, foi ela.
    expect.verdadeiro(muitas.dica.slice(0, -1).some((n) => !n.startsWith('ramo-0')), `sem busca a dica (a) já era toda ramo-0, a busca não prova nada: ${muitas.dica}`)
    await app.page.locator('#history-search').fill('ramo-0')
    const busca0 = await linhaCom(ids.discount, (e) => e.rotulos.length === 2 && e.rotulos.every((r) => typeof r === 'string' && r.startsWith('ramo-0')), 'duas etiquetas da busca ramo-0')
    expect.igual(busca0.mais, '+198', 'refs escondidas na busca ramo-0')
    expect.igual(busca0.dica.length, 21, 'linhas da dica na busca ramo-0')
    expect.igual(busca0.dica.at(-1), 'and 178 more', 'última linha da dica na busca ramo-0')
    expect.verdadeiro(busca0.dica.slice(0, -1).every((n) => n.startsWith('ramo-0')), `nomes da dica na busca ramo-0 (vagas de busca primeiro): ${busca0.dica}`)
    await app.page.locator('#history-search').fill('')
    await linhaCom(ids.discount, igualAoInicio, 'linha igual à de antes da busca ramo-0')
    await expect.pagina((n) => document.querySelectorAll('.commit-row').length === n, linhasAntes, 'lista com o mesmo número de linhas depois da busca ramo-0')

    // (d) o menu do +N tem o checkout de uma escondida; ao fazê-lo, ela vira a atual, e a linha segue com duas e "+198".
    const escondida = muitas.dica[0]
    await linhaDe(ids.discount).locator('.ref-more').click({ button: 'right' })
    await app.page.locator('.context-menu').waitFor()
    expect.igual(await menuTem(`Checkout ${escondida}`).count(), 1, `checkout de ${escondida} no menu do +N (d)`)
    await menuTem(`Checkout ${escondida}`).click()
    await expect.ate(async () => ((await app.git('branch', '--show-current')).trim() === escondida ? true : null), `branch atual no git é ${escondida}`)
    const trocada = await linhaCom(ids.discount, (e) => e.atual === `✓ ${escondida}`, `linha com ${escondida} como atual`)
    expect.verdadeiro(trocada.atualDentro && trocada.atualLargura > 0, `caixa da branch atual dentro do commit-main (d): largura ${trocada.atualLargura} px`)
    expect.igual(trocada.rotulos.length, 2, 'etiquetas visíveis depois do checkout (d)')
    expect.igual(trocada.mais, '+198', 'refs escondidas depois do checkout (d)')
    cabe(trocada, '(d)')

    // (e) HEAD destacado por fora, como o commit externo do cenário de alteração externa: `app.git` roda o git direto,
    // sem passar pelo backend, então não entra na conta de processos nem em erro. A tela tem de marcar o HEAD sem ação
    // própria. Sem o menu do commit: o item faz duas sondagens `show-ref` que saem com 1, e a vigia as conta como erro.
    // HEAD conta como uma ref: 200 branches + HEAD, duas visíveis e "+199".
    await app.git('checkout', '-q', '--detach', ids.discount)
    const destacada = await linhaCom(ids.discount, (e) => e.head && e.mais !== null, 'linha com HEAD destacado por fora e +N')
    expect.verdadeiro(destacada.rotulos.includes('HEAD'), `HEAD visível na linha (e): ${destacada.rotulos}`)
    expect.igual(destacada.rotulos.length, 2, 'etiquetas visíveis com HEAD destacado (e)')
    expect.igual(destacada.mais, '+199', 'refs escondidas com HEAD destacado (e)')
    cabe(destacada, '(e)')

    // (f) nomes longos: duas etiquetas, "+2", cada uma encurtada (o conteúdo não cabe na caixa) com a dica começando
    // pelo nome completo, e o assunto e o +N dentro da linha.
    const longos = await linhaCom(ids.loginSession, (e) => e.mais !== null, 'linha dos nomes longos com +N')
    expect.igual(longos.rotulos.length, 2, 'etiquetas visíveis (f)')
    expect.igual(longos.mais, '+2', 'refs escondidas (f)')
    expect.igual(longos.detalhe.map((d) => d.encurtada), [true, true], 'etiquetas encurtadas (f)')
    expect.igual(longos.detalhe.map((d) => d.titulo), longos.detalhe.map((d) => d.texto), 'dica das etiquetas começa pelo nome completo (f)')
    cabe(longos, '(f)')
  }
}
