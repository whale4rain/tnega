import { describe, expect, it } from 'vitest'
import { nextRevealLength, settleMarkdown, splitSettledMarkdown } from './streaming'

describe('splitSettledMarkdown', () => {
  it('keeps single-block text active', () => {
    expect(splitSettledMarkdown('Still writing the first paragraph')).toEqual({
      settled: '',
      active: 'Still writing the first paragraph',
    })
  })

  it('splits off completed leading paragraphs once a new plain block begins', () => {
    expect(splitSettledMarkdown('First paragraph.\n\nSecond paragraph.\n\nThird still writ')).toEqual({
      settled: 'First paragraph.\n\nSecond paragraph.',
      active: 'Third still writ',
    })
  })

  it('never splits inside an open code fence', () => {
    const open = 'Intro.\n\n```ts\nline1\n\nline2'
    expect(splitSettledMarkdown(open)).toEqual({ settled: '', active: open })
  })

  it('splits after a closed code fence when another paragraph follows', () => {
    expect(splitSettledMarkdown('Intro.\n\n```ts\nconst a = 1\n```\n\nTrailing **bo')).toEqual({
      settled: 'Intro.\n\n```ts\nconst a = 1\n```',
      active: 'Trailing **bo',
    })
  })

  it('avoids splitting when reference link definitions or list continuations exist', () => {
    const refs = 'See [docs][1].\n\nNext paragraph.\n\n[1]: https://example.com'
    expect(splitSettledMarkdown(refs)).toEqual({ settled: '', active: refs })
    const list = '- one\n\n- two'
    expect(splitSettledMarkdown(list)).toEqual({ settled: '', active: list })
  })

  it('keeps a GFM table whole in active until a blank line ends it', () => {
    const tableWithIntro = 'Summary.\n\n| File | Lines | Purpose |\n|---|---|---|\n| README.md | 6 | Overview |\np'
    expect(splitSettledMarkdown(tableWithIntro)).toEqual({ settled: '', active: tableWithIntro })

    const pipelessWithIntro = 'Summary.\n\nFile | Lines | Purpose\n---|--- |---\nREADME.md | 6 | Overview\np'
    expect(splitSettledMarkdown(pipelessWithIntro)).toEqual({ settled: '', active: pipelessWithIntro })

    const completedTable = 'Summary.\n\n| File | Lines | Purpose |\n|---|---|---|\n| README.md | 6 | Overview |\n\nOutro'
    expect(splitSettledMarkdown(completedTable)).toEqual({
      settled: 'Summary.\n\n| File | Lines | Purpose |\n|---|---|---|\n| README.md | 6 | Overview |',
      active: 'Outro',
    })
  })
})

describe('settleMarkdown', () => {
  it('drops an unclosed bold marker at the start of a heading line', () => {
    expect(settleMarkdown('**How')).toBe('How')
  })

  it('keeps closed bold and drops only the dangling one', () => {
    expect(settleMarkdown('**Canopy** keeps **rain')).toBe('**Canopy** keeps rain')
  })

  it('drops a dangling inline code tick', () => {
    expect(settleMarkdown('run `sh date')).toBe('run sh date')
  })

  it('closes an open code fence and leaves its content alone', () => {
    expect(settleMarkdown('Here:\n\n```ts\nconst a = **b')).toBe('Here:\n\n```ts\nconst a = **b\n```')
  })

  it('leaves a closed fence and the text after it as written', () => {
    const text = '```\ncode\n```\n\nDone **now**'
    expect(settleMarkdown(text)).toBe(text)
  })

  it('keeps list bullets', () => {
    expect(settleMarkdown('- one\n- two')).toBe('- one\n- two')
    expect(settleMarkdown('* one\n* tw')).toBe('* one\n* tw')
  })

  it('hides a table row until its separator arrives', () => {
    expect(settleMarkdown('Parts:\n\n| Part | Use')).toBe('Parts:')
    const table = 'Parts:\n\n| Part | Use |\n| --- | --- |\n| Canopy'
    expect(settleMarkdown(table)).toBe(table)
  })

  it('holds back an incomplete trailing row without a pipe below a GFM table', () => {
    const piped = '| File | Lines | Purpose |\n|---|---|---|\n| README.md | 6 | Overview |\np'
    expect(settleMarkdown(piped)).toBe('| File | Lines | Purpose |\n|---|---|---|\n| README.md | 6 | Overview |')

    const pipeless = 'File | Lines | Purpose\n--- | --- | ---\nREADME.md | 6 | Project overview and file map\np'
    expect(settleMarkdown(pipeless)).toBe('File | Lines | Purpose\n--- | --- | ---\nREADME.md | 6 | Project overview and file map')

    const withNextPipe = 'File | Lines | Purpose\n--- | --- | ---\nREADME.md | 6 | Project overview and file map\npackage.json | 12 | Manifest'
    expect(settleMarkdown(withNextPipe)).toBe(withNextPipe)

    const withBlankLine = '| File | Lines | Purpose |\n|---|---|---|\n| README.md | 6 | Overview |\n\nSummary'
    expect(settleMarkdown(withBlankLine)).toBe(withBlankLine)

    const multiLineProse = '| File | Lines | Purpose |\n|---|---|---|\n| README.md | 6 | Overview |\nFirst note\nSecond note'
    expect(settleMarkdown(multiLineProse)).toBe(multiLineProse)
  })

  it('keeps the words of a link whose target has not arrived', () => {
    expect(settleMarkdown('See [the docs](https://exa')).toBe('See the docs')
    expect(settleMarkdown('See [the do')).toBe('See the do')
    expect(settleMarkdown('See [the docs](https://example.com) now')).toBe('See [the docs](https://example.com) now')
  })

  it('does not touch underscores inside words', () => {
    expect(settleMarkdown('use write_file and')).toBe('use write_file and')
  })
})

describe('nextRevealLength', () => {
  it('moves at least one character a frame', () => {
    expect(nextRevealLength(10, 11, 1)).toBe(11)
    expect(nextRevealLength(10, 200, 0)).toBe(11)
  })

  it('drains a burst within about the catch-up time', () => {
    let shown = 0
    let frames = 0
    while (shown < 600 && frames < 100) { shown = nextRevealLength(shown, 600, 16); frames++ }
    expect(shown).toBe(600)
    expect(frames).toBeLessThan(60)
  })

  it('never passes the target', () => {
    expect(nextRevealLength(5, 6, 1000)).toBe(6)
    expect(nextRevealLength(8, 6, 16)).toBe(6)
  })
})
