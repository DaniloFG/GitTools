import { describe, expect, it } from 'vitest'
import { revsOf } from '../src/renderer/src/branchRev'
import type { BranchInfo } from '../src/shared/types'

const branch = (name: string, rev?: string): BranchInfo => ({
  name,
  ...(rev === undefined ? {} : { rev }),
  fullRef: `refs/heads/${name}`,
  remote: null,
  sha: 'a',
  upstream: null,
  ahead: 0,
  behind: 0,
  current: false,
  date: 0,
  subject: ''
})

describe('revsOf', () => {
  it('converte só o nome que tem revisão própria', () => {
    const revOf = revsOf([branch('x', 'heads/x'), branch('main')])
    expect(revOf('x')).toBe('heads/x')
    expect(revOf('main')).toBe('main')
  })

  it('devolve o próprio texto para sha, tag, HEAD e texto digitado', () => {
    const revOf = revsOf([branch('x', 'heads/x')])
    for (const text of ['', 'HEAD', 'tags/x', 'a'.repeat(40), 'x~1', 'constructor']) expect(revOf(text)).toBe(text)
    expect(revsOf([])('x')).toBe('x')
  })
})
