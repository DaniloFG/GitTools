// Primeira carga sob demanda: o pedaço de Alterações, Arquivos e Git log só chega depois da primeira tela. O pedido
// é segurado: o Histórico aparece sem ele, e a aba Alterações espera o pedaço, sem desenhar nada antes.
export default {
  id: 'primeira-carga-sob-demanda',
  tela: 'History',
  area: 'interface',
  orcamento: { ms: 15000, nos: 5000, erros: 0, git: 0 },
  async passos(app, expect) {
    const { page } = app
    let pedidos = 0
    let chegou = false
    let liberar
    const solto = new Promise((resolver) => {
      liberar = resolver
    })
    // Segura a resposta do pedaço até o cenário soltar: é o intervalo em que a primeira tela já está na tela.
    const segurar = async (rota) => {
      pedidos += 1
      chegou = true
      await solto
      await rota.continue()
    }
    await page.route('**/workScreens-*.js', segurar)
    try {
      // `domcontentloaded`: o carregamento da página não espera o pedaço segurado.
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect.visivel('.commit-row', 5)
      await expect.ate(async () => chegou, 'pedaço de Alterações, Arquivos e Git log pedido depois da primeira tela')

      // Clica com o pedaço ainda segurado; só então solta, e a aba desenha os painéis.
      await app.aba('Changes')
      liberar()
      await expect.visivel('[data-slot="changes.unstaged"] .file-item', 1)

      await app.aba('Files')
      await expect.visivel('[data-slot="files.list"] .file-item', 1)
      await app.aba('Git log')
      await expect.visivel('.gitlog-command', 1)
      await app.aba('History')
      await expect.visivel('.commit-row', 5)

      // Depois de pronto, as três abrem de novo sem novo pedido do pedaço.
      await app.aba('Changes')
      await expect.visivel('[data-slot="changes.unstaged"] .file-item', 1)
      await app.aba('Files')
      await expect.visivel('[data-slot="files.list"] .file-item', 1)
      await app.aba('Git log')
      await expect.visivel('.gitlog-command', 1)

      expect.igual(pedidos, 1, 'pedidos do pedaço de Alterações, Arquivos e Git log')
    } finally {
      // Solta a resposta se a falha veio antes, e tira a rota: o cenário seguinte não pode herdá-la.
      liberar()
      await page.unroute('**/workScreens-*.js', segurar)
    }
  }
}
