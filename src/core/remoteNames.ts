// Nomes dos remotos e o corte de uma ref remota (`<remoto>/<branch>`). O remoto pode ter barra no nome
// (`my/remote`) e o `for-each-ref` não tem campo que diga qual é o dono da ref: os nomes saem do `config` do
// repositório, lido direto do disco para não abrir um processo a mais a cada atualização da tela.
// Limite conhecido: remoto definido fora desse arquivo (include, config global) não entra, e a ref dele é cortada
// na primeira barra.

import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** Um `config` maior que isto não é lido. */
const CONFIG_MAX_BYTES = 1024 * 1024

/**
 * Cabeçalho `[remote "nome"]`. Expressão linear (o config é entrada hostil): as duas alternativas do nome não se
 * sobrepõem, então não há retrocesso que se multiplique.
 */
const REMOTE_HEADER = /^[ \t]*\[[ \t]*remote[ \t]+"((?:[^"\\\r\n]|\\.)*)"[ \t]*\]/gim

export function parseRemoteNames(text: string): Set<string> {
  return new Set(Array.from(text.matchAll(REMOTE_HEADER), (m) => m[1].replace(/\\(.)/g, '$1')))
}

/** Há mais de uma barra: só nesse caso o nome do remoto muda o corte, e vale ler o config. */
export const hasSeveralSlashes = (short: string): boolean => short.indexOf('/') !== short.lastIndexOf('/')

/**
 * Separa `<remoto>/<branch>` no maior prefixo que está em `names`; sem nenhum, na primeira barra. Anda pelas barras
 * da ref consultando o conjunto, sem percorrer a lista de remotos. Null se não há remoto e branch para separar.
 */
export function splitRemoteRef(short: string, names: ReadonlySet<string>): { remote: string; branch: string } | null {
  const first = short.indexOf('/')
  if (first <= 0) return null
  let cut = first
  for (let i = first; i !== -1; i = short.indexOf('/', i + 1)) {
    if (names.has(short.slice(0, i))) cut = i
  }
  const branch = short.slice(cut + 1)
  return branch ? { remote: short.slice(0, cut), branch } : null
}

/** Texto de um arquivo comum dentro do teto. `O_NONBLOCK`: um FIFO posto no lugar não trava a abertura. */
async function readCapped(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > CONFIG_MAX_BYTES) throw new RangeError(path)
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

/** Remotos do `config` do repositório. Qualquer erro dá conjunto vazio: o corte volta a ser na primeira barra. */
export async function readRemoteNames(gitDir: string): Promise<Set<string>> {
  try {
    // Num worktree, a pasta .git dele só aponta (em `commondir`) para a comum, onde está o config.
    const commondir = await readCapped(join(gitDir, 'commondir')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const common = commondir.trim() ? resolve(gitDir, commondir.trim()) : gitDir
    return parseRemoteNames(await readCapped(join(common, 'config')))
  } catch {
    return new Set()
  }
}
