// Tag com o nome de uma branch (#300): na barra lateral ela aparece com o próprio nome, "nova branch desta tag" nasce
// no commit da tag e apagar pelo menu remove a tag e deixa a branch. "release" é uma branch no HEAD da main e uma tag
// num commit antigo, então quem atingir a branch no lugar da tag aparece no git.
export default {
  id: 'tag-homonima-apagar',
  tela: 'Branches',
  area: 'branches',
  orcamento: { ms: 15000, nos: 5000, erros: 0, git: 0 },
  escreve: true,
  async passos(app, expect) {
    const { ids } = await app.repoNovo({
      wip: false,
      nome: 'apagar-tag-homonima-e2e',
      async preparar({ ids }) {
        await app.git('branch', 'release')
        await app.git('tag', 'release', ids.loginForm)
      }
    })
    const sha = async (ref) => (await app.git('rev-parse', ref)).trim()
    const branchSha = await sha('refs/heads/release')
    expect.verdadeiro(branchSha !== ids.loginForm, 'branch e tag deveriam estar em commits diferentes')

    await app.aba('Branches')
    // Tags e Stashes dividem o mesmo grupo de abas: um cenário anterior pode ter deixado Stashes à frente.
    await app.page.locator('.dock-tab[data-view="tags"]').click()
    // Branches trazem `data-copy`; as linhas de tag, não.
    const tag = app.page.locator('.branch-item:not([data-copy])').filter({ has: app.page.locator('.branch-name:text-is("release")') })
    const menu = async (texto) => {
      await tag.click({ button: 'right' })
      await app.page.locator('.context-menu button', { hasText: texto }).click()
    }
    await tag.waitFor()
    expect.igual(await tag.count(), 1, 'linha da tag com o próprio nome')

    await menu('New branch from this tag')
    await app.page.locator('.modal').waitFor()
    await app.page.locator('.modal .field input').fill('da-tag')
    await app.page.locator('.modal input[type="checkbox"]').setChecked(false)
    await app.page.locator('.modal .modal-footer button.primary').click()
    await app.page.locator('.modal').waitFor({ state: 'detached' })
    await expect.visivel('.branch-item[data-copy="da-tag"]', 1)
    expect.igual(await sha('refs/heads/da-tag'), ids.loginForm, 'commit da branch criada a partir da tag')

    await menu('Delete tag')
    await app.page.locator('.modal').waitFor()
    await app.page.locator('.modal .modal-footer button', { hasText: 'Delete' }).click()
    await app.page.locator('.modal').waitFor({ state: 'detached' })
    await expect.ate(async () => (await app.git('for-each-ref', 'refs/tags/release')).trim() === '', 'tag release apagada')
    await tag.waitFor({ state: 'detached' })
    expect.igual(await sha('refs/heads/release'), branchSha, 'a branch continua no mesmo commit')
  }
}
