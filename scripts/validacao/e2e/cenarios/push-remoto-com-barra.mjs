// Remoto com barra no nome (#299): no diálogo de push de uma branch sem upstream, escolher `my/remote` no select envia
// para ele, e só para ele. O `origin` existe para o padrão do select ser outro. Conferido com `git ls-remote`.
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export default {
  id: 'push-remoto-com-barra',
  tela: 'Branches',
  area: 'branches',
  orcamento: { ms: 15000, nos: 5000, erros: 0, git: 0 },
  escreve: true,
  async passos(app, expect) {
    let origem = ''
    let comBarra = ''
    await app.repoNovo({
      wip: false,
      nome: 'push-barra-e2e',
      async preparar({ dir }) {
        // Os bares ficam ao lado do repositório, na pasta temporária que o runner apaga ao fim.
        const bare = async (nome) => {
          const caminho = join(dirname(dir), nome)
          await mkdir(caminho, { recursive: true })
          await execFileAsync('git', ['init', '-q', '--bare', caminho])
          return caminho
        }
        origem = await bare('origem.git')
        comBarra = await bare('com-barra.git')
        await app.git('remote', 'add', 'origin', origem)
        await app.git('remote', 'add', 'my/remote', comBarra)
        await app.git('branch', 'entrega')
      }
    })
    const noRemoto = async (caminho) => (await execFileAsync('git', ['ls-remote', '--heads', caminho], { encoding: 'utf8' })).stdout.trim()
    const sha = (await app.git('rev-parse', 'refs/heads/entrega')).trim()

    await app.aba('Branches')
    await app.page.locator('.branch-item[data-copy="entrega"]').click({ button: 'right' })
    await app.page.locator('.context-menu button', { hasText: 'Push…' }).click()
    await app.page.locator('.modal').waitFor()
    await app.page.locator('.modal .field select').selectOption('my/remote')
    await app.page.locator('.modal .modal-footer button.primary').click()
    await app.page.locator('.modal').waitFor({ state: 'detached' })

    await expect.ate(async () => (await noRemoto(comBarra)) === `${sha}\trefs/heads/entrega`, 'branch entrega no remoto my/remote')
    await expect.ate(async () => (await app.git('for-each-ref', '--format=%(upstream)', 'refs/heads/entrega')).trim() === 'refs/remotes/my/remote/entrega', 'upstream em my/remote')
    expect.igual(await noRemoto(origem), '', 'nada enviado ao origin')
  }
}
