// #285: clicar numa tela do topo (até na já aberta) não refaz o layout. O painel fechado continua fechado, também
// depois de recarregar, e cada tela volta à aba escolhida nela, mesmo num grupo que mistura painéis de várias telas.
// Só uma ação que aponta um painel (clicar num arquivo, o atalho de pesquisa) o traz de volta. Só leitura.

const CHAVE = 'gittools.layout.dock'
const ASSUNTO = 'Cart: discount codes'

const aba = (view) => `.dock-tab[data-view="${view}"]`

export default {
  id: 'regressao-285-layout-por-tela',
  tela: 'History',
  area: 'interface',
  orcamento: { ms: 30000, nos: 5000, erros: 0, git: 0 },
  async passos(app, expect) {
    const { page } = app
    const lerDock = () => page.evaluate((chave) => localStorage.getItem(chave), CHAVE)
    const apagarDock = () => page.evaluate((chave) => localStorage.removeItem(chave), CHAVE)

    /** Abre a tela e espera um painel que só ela tem: daí em diante, a falta de uma aba quer dizer que ela não voltou. */
    async function abrir(tela, marca) {
      await app.aba(tela)
      await expect.visivel(aba(marca), 1)
    }
    const history = () => abrir('History', 'history')
    const changes = () => abrir('Changes', 'changes.commit')
    const files = () => abrir('Files', 'files.list')

    async function ausente(view, momento) {
      expect.igual(await page.locator(aba(view)).count(), 0, `${momento}: a aba ${view} deveria continuar fechada`)
    }
    const aFrente = (view, momento) => expect.pagina((s) => !!document.querySelector(s), `${aba(view)}.active`, `${momento}: ${view} à frente`)
    async function fechar(view) {
      await page.locator(`${aba(view)} .dock-tab-close`).click()
      await expect.pagina((s) => !document.querySelector(s), aba(view), `a aba ${view} fechada`)
    }

    try {
      // Parte do arranjo padrão: o que um cenário anterior tenha deixado gravado não vale aqui.
      await apagarDock()
      // Com alterações pendentes: o último passo precisa de um arquivo rastreado na lista de Changes.
      await app.repoNovo({ wip: true, nome: 'layout-por-tela-e2e' })

      await history()
      await fechar('commit.diff')
      const gravado = await lerDock()
      expect.verdadeiro(gravado !== null, 'fechar um painel deveria gravar o arranjo')
      await history()
      await ausente('commit.diff', 'clicar em History já aberta')
      expect.igual(await lerDock(), gravado, 'arranjo gravado depois de clicar na tela já aberta')

      await changes()
      await fechar('changes.diff')
      await history()
      await ausente('commit.diff', 'voltar a History')
      await changes()
      await ausente('changes.diff', 'voltar a Changes')

      await page.reload()
      await expect.visivel(aba('history'), 1)
      await expect.pagina(() => !!document.querySelector('.screen-tab.active')?.textContent.includes('History'), undefined, 'History como tela inicial')
      await ausente('commit.diff', 'depois de recarregar')
      await changes()
      await ausente('changes.diff', 'depois de recarregar')

      // O grupo do diff mistura telas: a escolha feita em Files sobrevive à ação feita em History.
      await files()
      await page.locator(aba('files.editor')).click()
      await aFrente('files.editor', 'clicar na aba Editor')
      await history()
      await ausente('commit.diff', 'antes de clicar num arquivo')
      await page.locator('.commit-row', { hasText: ASSUNTO }).click()
      await expect.pagina((s) => document.querySelector('[data-slot="commit.message"] h3')?.textContent === s, ASSUNTO, `detalhes de "${ASSUNTO}"`)
      await page.locator('[data-slot="commit.files"] .file-item', { hasText: 'cart.js' }).first().click()
      await aFrente('commit.diff', 'clicar num arquivo do commit')
      await changes()
      await ausente('changes.diff', 'depois de o clique num arquivo trazer só o Commit diff')
      await files()
      await aFrente('files.editor', 'voltar a Files')

      // O atalho de pesquisa aponta o painel History: com ele fechado, a marca da tela passa a ser a Descrição.
      await history()
      await fechar('history')
      await changes()
      await page.keyboard.press('Control+f')
      await expect.pagina(() => document.activeElement?.id === 'history-search', undefined, 'o campo de pesquisa do histórico com o foco')
      await expect.visivel(aba('history'), 1)
      await changes()
      await ausente('changes.diff', 'depois do atalho de pesquisa')

      // Pedir só o histórico de um arquivo não reabre o Blame fechado.
      await files()
      await fechar('files.blame')
      await changes()
      await page.locator('[data-slot^="changes."] .file-item', { hasText: 'cart.js' }).first().click({ button: 'right' })
      await page.locator('.context-menu button').filter({ hasText: 'File history' }).click()
      await aFrente('files.history', 'pedir o histórico do arquivo')
      await ausente('files.blame', 'depois de pedir só o histórico')
    } finally {
      // O arranjo é do navegador e o app é o mesmo para todos os cenários. Falha na limpeza não esconde a do cenário.
      await apagarDock().catch(() => undefined)
      await page.reload().catch(() => undefined)
      await expect.visivel(aba('history'), 1).catch(() => undefined)
    }
  }
}
