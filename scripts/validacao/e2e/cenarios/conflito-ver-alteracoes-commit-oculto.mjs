// #289: o botão "Show changes" da tela Conflitos traz de volta o painel Commit mesmo que o usuário o tenha ocultado,
// porque o passo seguinte é concluir o merge por ele. O cenário oculta Commit e Diff, resolve o conflito, clica no
// botão do rodapé e espera o Commit de volta, com o Diff ainda oculto. Depois o merge é concluído pela caixa de commit,
// e o git confirma: dois pais, MERGE_HEAD encerrado, árvore limpa e os dois lados no arquivo.
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const CHAVE = 'gittools.layout.dock'

const aba = (view) => `.dock-tab[data-view="${view}"]`

export default {
  id: 'conflito-ver-alteracoes-commit-oculto',
  tela: 'Conflitos',
  area: 'conflitos',
  orcamento: { ms: 20000, nos: 5000, erros: 0, git: 0 },
  escreve: true,
  async passos(app, expect) {
    const { page } = app
    const apagarDock = () => page.evaluate((chave) => localStorage.removeItem(chave), CHAVE)

    async function ausente(view, momento) {
      expect.igual(await page.locator(aba(view)).count(), 0, `${momento}: a aba ${view} deveria continuar fechada`)
    }
    async function fechar(view) {
      await page.locator(`${aba(view)} .dock-tab-close`).click()
      await expect.pagina((s) => !document.querySelector(s), aba(view), `a aba ${view} fechada`)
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
      await apagarDock()
      // Merge que para em conflito, feito fora do backend (o código de saída 1 é o esperado).
      const { dir, ids } = await app.repoNovo({
        wip: false,
        nome: 'conflito-commit-oculto-e2e',
        async preparar() {
          await app.git('merge', '--no-ff', 'feature/member-price').then(
            () => { throw new Error('o merge deveria parar em conflito') },
            (erro) => { if (erro.code !== 1) throw erro }
          )
        }
      })
      const antes = (await app.git('rev-parse', 'HEAD')).trim()
      const mergeHead = (await app.git('rev-parse', 'MERGE_HEAD')).trim()
      expect.verdadeiro(mergeHead.length >= 40, 'MERGE_HEAD deveria existir durante o conflito')

      // Oculta o Commit (o caso do problema) e o Diff, que o botão não deve trazer de volta.
      await app.aba('Changes')
      await expect.visivel(aba('changes.commit'), 1)
      await fechar('changes.commit')
      await fechar('changes.diff')
      await ausente('changes.commit', 'com o painel ocultado')
      await ausente('changes.diff', 'com o painel ocultado')

      await page.locator('button.operation-title').click()
      await page.locator('.conflicts-screen').waitFor()
      await page.locator('.conflicts-row').first().click()
      await page.locator('.conflict-editor .merge-editor').waitFor()
      await page.locator('.conflict-editor button', { hasText: /Keep both|Both/ }).first().click()
      await page.locator('.conflict-editor-foot button.primary').click()
      await expect.pagina(() => !document.querySelector('.conflict-editor') && document.querySelectorAll('.conflicts-row').length === 0, null, 'conflito resolvido na tela')
      expect.igual((await app.git('diff', '--name-only', '--diff-filter=U')).trim(), '', 'sem entrada de conflito no índice')
      // Ainda é um merge em andamento: o commit é que o encerra.
      expect.igual((await app.git('rev-parse', 'MERGE_HEAD')).trim(), mergeHead, 'MERGE_HEAD antes do commit')

      // Botão do rodapé da tela Conflitos (só aparece com merge em andamento): tem de trazer o painel Commit de volta.
      await page.locator('.conflicts-foot button', { hasText: 'Show changes' }).click()
      await expect.pagina(() => !document.querySelector('.conflicts-screen'), null, 'tela Conflitos fechada')
      await expect.visivel(`${aba('changes.commit')}.active`, 1)
      await page.locator('.commit-box textarea').waitFor()
      await ausente('changes.diff', 'depois do botão Show changes')

      // Conclui o merge pela caixa de commit. O assunto do merge costuma vir preenchido pelo git (MERGE_MSG); se vier
      // vazio, o cenário digita um.
      const textarea = page.locator('.commit-box textarea')
      if ((await textarea.inputValue()).trim() === '') await textarea.fill('Merge feature/member-price')
      await expect.pagina(() => !document.querySelector('.commit-box .commit-actions button')?.disabled, null, 'botão de commit habilitado')
      await page.locator('.commit-box .commit-actions button').click()

      await expect.ate(async () => (await app.git('rev-parse', 'HEAD')).trim() !== antes, 'novo commit no HEAD')
      expect.igual((await app.git('rev-parse', 'HEAD^1')).trim(), antes, 'primeiro pai do merge')
      expect.igual((await app.git('rev-parse', 'HEAD^2')).trim(), ids.memberPrice, 'segundo pai do merge')
      expect.igual(await app.git('status', '--porcelain'), '', 'status depois do commit')
      const aberto = await access(join(dir, '.git', 'MERGE_HEAD')).then(() => true, () => false)
      expect.igual(aberto, false, 'merge ainda aberto')
      const conteudo = await readFile(join(dir, 'src/cart.js'), 'utf8')
      expect.verdadeiro(conteudo.includes('applyDiscount') && conteudo.includes('memberPrice') && !/^(<<<<<<<|>>>>>>>)/m.test(conteudo), 'o arquivo deveria ter os dois lados e nenhum marcador')
      await expect.pagina(() => !document.querySelector('.operation-banner'), null, 'faixa da operação removida')
      passou = true
    } finally {
      // Limpeza. Se o cenário já falhou, o erro dele é o que sai: a limpeza não o troca. Se passou, uma limpeza que
      // falhou reprova, porque o próximo cenário começaria num estado que ninguém conferiu.
      await limpar().catch((erro) => {
        if (passou) throw erro
      })
    }
  }
}
