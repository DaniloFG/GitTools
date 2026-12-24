// #288: um painel fixado mostra o mesmo painel em duas telas, e a escolha de aba de uma não pode tomar o lugar da
// escolha da outra. Com o Commit diff fixado em Files pelo menu e o Editor escolhido lá, clicar num arquivo de commit
// em History põe o Commit diff à frente só em History: Files continua no Editor, também depois de recarregar, e o
// painel fixado segue na tela. Só leitura.

const CHAVE = 'gittools.layout.dock'
const ASSUNTO = 'Cart: discount codes'

const aba = (view) => `.dock-tab[data-view="${view}"]`

export default {
  id: 'regressao-288-aba-com-painel-fixado',
  tela: 'Files',
  area: 'interface',
  orcamento: { ms: 20000, nos: 5000, erros: 0, git: 0 },
  async passos(app, expect) {
    const { page } = app
    const apagarDock = () => page.evaluate((chave) => localStorage.removeItem(chave), CHAVE)

    /** Abre a tela e espera um painel que só ela tem: daí em diante, a aba à frente já é a desta tela. */
    async function abrir(tela, marca) {
      await app.aba(tela)
      await expect.visivel(aba(marca), 1)
    }
    const history = () => abrir('History', 'history')
    const files = () => abrir('Files', 'files.list')
    const aFrente = (view, momento) => expect.pagina((s) => !!document.querySelector(s), `${aba(view)}.active`, `${momento}: ${view} à frente`)

    /** Fixa o Commit diff na tela aberta pelo menu ⚙ → Appearance → Panels from other screens → History. */
    async function fixarCommitDiff() {
      await page.locator('.toolbar .tb-menu').click({ timeout: 10_000 })
      await page.locator('.context-menu button').filter({ hasText: /^Appearance/ }).hover()
      await page.locator('.context-menu button').filter({ hasText: /^Panels from other screens/ }).hover()
      await page.locator('.context-menu button').filter({ hasText: /^History/ }).hover()
      await page.locator('.context-menu button').filter({ hasText: /^\s*[✓]?\s*Commit diff$/ }).click({ timeout: 10_000 })
      await page.locator('.context-menu').first().waitFor({ state: 'detached' })
    }

    /** Volta ao arranjo padrão e à tela inicial (History): usado no fim, com ou sem falha do cenário. */
    async function limpar() {
      await apagarDock()
      await page.reload()
      await expect.visivel(aba('history'), 1)
    }

    let passou = false
    try {
      // Parte do arranjo padrão: o que um cenário anterior tenha deixado gravado não vale aqui.
      await limpar()

      await files()
      await fixarCommitDiff()
      await expect.visivel(aba('commit.diff'), 1)
      await page.locator(aba('files.editor')).click()
      await aFrente('files.editor', 'clicar na aba Editor')

      await history()
      await page.locator('.commit-row', { hasText: ASSUNTO }).click()
      await expect.pagina((s) => document.querySelector('[data-slot="commit.message"] h3')?.textContent === s, ASSUNTO, `detalhes de "${ASSUNTO}"`)
      await page.locator('[data-slot="commit.files"] .file-item', { hasText: 'cart.js' }).first().click()
      await aFrente('commit.diff', 'clicar num arquivo do commit')

      await files()
      await aFrente('files.editor', 'voltar a Files')
      await expect.visivel(aba('commit.diff'), 1)

      // A escolha de cada tela é gravada com o arranjo. A tela aberta não é: recarregar volta a History.
      await page.reload()
      await expect.visivel(aba('history'), 1)
      await files()
      await aFrente('files.editor', 'depois de recarregar')
      await expect.visivel(aba('commit.diff'), 1)

      await history()
      await aFrente('commit.diff', 'voltar a History')
      passou = true
    } finally {
      // O arranjo é do navegador e o app é o mesmo para todos os cenários. Se o cenário já falhou, o erro dele é o que
      // sai; se passou, uma limpeza que falhou reprova, porque o próximo começaria num estado que ninguém conferiu.
      await limpar().catch((erro) => {
        if (passou) throw erro
      })
    }
  }
}
