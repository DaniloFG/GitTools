// Branch e tag de mesmo nome (#294): a etiqueta da branch no History continua com menu e duplo clique, e as ações
// atingem a branch, não a tag. "release" é uma branch um commit à frente da main e uma tag num commit antigo, já
// contido na main: um merge da tag não mudaria nada. Tudo conferido no git de verdade; as esperas são por condição.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export default {
  id: 'history-etiqueta-tag-homonima',
  tela: 'History',
  area: 'historico',
  orcamento: { ms: 15000, nos: 5000, erros: 0, git: 0 },
  escreve: true,
  async passos(app, expect) {
    const { ids } = await app.repoNovo({
      wip: false,
      nome: 'tag-homonima-e2e',
      async preparar({ dir, ids }) {
        await app.git('checkout', '-q', '-b', 'release')
        await writeFile(join(dir, 'RELEASE.md'), 'release\n')
        await app.git('add', 'RELEASE.md')
        // Data fixa, depois de todas as do repositório de exemplo: o commit fica no topo do histórico.
        const data = '2026-10-17T10:00:00Z'
        await execFileAsync('git', ['commit', '-q', '-m', 'Release notes'], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: data, GIT_COMMITTER_DATE: data } })
        await app.git('checkout', '-q', 'main')
        await app.git('tag', 'release', ids.loginForm)
      }
    })
    const sha = async (ref) => (await app.git('rev-parse', ref)).trim()
    const headRef = async () => (await app.git('symbolic-ref', 'HEAD')).trim()
    const branchSha = await sha('refs/heads/release')

    const etiqueta = (nome) => app.page.locator('.commit-row .ref-branch', { hasText: nome })
    const item = (texto) => app.page.locator('.context-menu button', { hasText: texto })
    const abreMenu = async (nome) => {
      await etiqueta(nome).click({ button: 'right' })
      await app.page.locator('.context-menu').waitFor()
    }
    const naBarra = (nome) => expect.pagina((n) => document.querySelector('.current-branch')?.textContent?.trim() === `⎇ ${n}`, nome, `${nome} como branch atual na barra`)

    await app.aba('History')
    await expect.visivel('.commit-row .ref-branch', 2)

    // Botão direito na etiqueta da branch abre o menu dela.
    await abreMenu('release')
    expect.igual(await item('Checkout release').count(), 1, 'checkout no menu da etiqueta')
    await app.page.keyboard.press('Escape')
    await app.page.locator('.context-menu').waitFor({ state: 'detached' })

    // Duplo clique troca para a branch, com o HEAD nela (não destacado na tag).
    await etiqueta('release').dblclick()
    await naBarra('release')
    expect.igual(await headRef(), 'refs/heads/release', 'HEAD depois do duplo clique')
    expect.igual(await sha('HEAD'), branchSha, 'commit do HEAD')
    await etiqueta('main').dblclick()
    await naBarra('main')

    // Merge na atual, pelo menu: traz a branch.
    await abreMenu('release')
    await item('Merge release into main').click()
    await expect.ate(async () => (await sha('refs/heads/main')) === branchSha, 'main com o commit da branch release')

    // A tela já mostra a main no commit novo antes de abrir o próximo menu.
    await expect.pagina(
      (sha7) => [...document.querySelectorAll('.commit-row')].some((r) => r.querySelector('.commit-sha')?.textContent?.trim() === sha7 && r.querySelector('.ref-current')?.textContent?.includes('main')),
      branchSha.slice(0, 7),
      'etiqueta de main no commit da release'
    )

    // Apagar pelo menu remove a branch e deixa a tag.
    await abreMenu('release')
    await item('Delete…').click()
    await app.page.locator('.modal').waitFor()
    await app.page.locator('.modal .modal-footer button', { hasText: 'Delete' }).click()
    await app.page.locator('.modal').waitFor({ state: 'detached' })
    await expect.ate(async () => (await app.git('for-each-ref', 'refs/heads/release')).trim() === '', 'branch release apagada')
    await expect.pagina(() => ![...document.querySelectorAll('.commit-row .ref-branch')].some((e) => e.textContent.includes('release')), null, 'etiqueta da branch fora do histórico')
    expect.igual(await sha('refs/tags/release'), ids.loginForm, 'a tag continua no mesmo commit')
  }
}
