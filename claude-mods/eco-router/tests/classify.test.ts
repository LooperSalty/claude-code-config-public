import { describe, expect, test } from 'claude-code/testing'

import {
  applyMode,
  classify,
  isDowngrade,
  normalize,
  parseLlmVerdict,
  rankOf,
} from '../hooks/classify'
import { isMutating } from '../hooks/guard'

describe('classify', () => {
  test('reading and searching go to haiku, in French and English', () => {
    expect(classify('Chercher les appels à fetch', '').verdict).toBe('haiku')
    expect(classify('Résumer le README', '').verdict).toBe('haiku')
    expect(classify('Find the config loader', '').verdict).toBe('haiku')
    expect(classify('Explore the utils folder', '').verdict).toBe('haiku')
  })

  test('routine implementation goes to sonnet', () => {
    expect(classify('Implémenter le formulaire', '').verdict).toBe('sonnet')
    expect(classify('Write unit tests for parser', '').verdict).toBe('sonnet')
    expect(classify('Corriger le bug du menu', '').verdict).toBe('sonnet')
  })

  test('the leading verb decides between search and implementation', () => {
    expect(classify('Find and fix the typo', '').verdict).toBe('haiku')
    expect(classify('Fix the typo you find', '').verdict).toBe('sonnet')
  })

  test('heavy reasoning and security stay on the parent', () => {
    expect(classify('Plan the migration', '').verdict).toBe('parent')
    expect(classify('Audit du module de paiement', '').verdict).toBe('parent')
    expect(classify('Search files', 'Review the security of the login flow').verdict).toBe('parent')
    expect(classify('Revoir architecture', '').verdict).toBe('parent')
  })

  test('nothing recognisable is ambiguous', () => {
    expect(classify('Handle the thing', 'Do what is needed').verdict).toBe('ambiguous')
  })

  test('the prompt decides when the description says nothing', () => {
    expect(classify('Task 3', 'Please list every TODO in src').verdict).toBe('haiku')
  })
})

describe('applyMode', () => {
  const heavy = { verdict: 'parent', reason: '' } as const
  const unknown = { verdict: 'ambiguous', reason: '' } as const

  test('off routes nothing', () => {
    expect(applyMode('off', { verdict: 'haiku', reason: '' }, false)).toBe('parent')
  })
  test('equilibre keeps heavy work on the parent and ambiguity for the LLM', () => {
    expect(applyMode('equilibre', heavy, false)).toBe('parent')
    expect(applyMode('equilibre', unknown, false)).toBe('ambiguous')
  })
  test('max-eco sends heavy and ambiguous work to sonnet, but never critical work', () => {
    expect(applyMode('max-eco', heavy, false)).toBe('sonnet')
    expect(applyMode('max-eco', unknown, false)).toBe('sonnet')
    expect(applyMode('max-eco', heavy, true)).toBe('parent')
  })
})

describe('models', () => {
  test('ranks model ids and aliases', () => {
    expect(rankOf('claude-haiku-5-5')).toBe(1)
    expect(rankOf('sonnet')).toBe(2)
    expect(rankOf('claude-opus-5-5')).toBe(3)
    expect(rankOf('claude-fable-5-1')).toBe(3)
  })
  test('only ever routes down', () => {
    expect(isDowngrade('haiku', 'claude-opus-5-5')).toBe(true)
    expect(isDowngrade('sonnet', 'claude-sonnet-5-5')).toBe(false)
    expect(isDowngrade('sonnet', 'claude-haiku-5-5')).toBe(false)
  })
  test('reads the LLM verdict, parent when unclear', () => {
    expect(parseLlmVerdict(' Haiku.')).toBe('haiku')
    expect(parseLlmVerdict('sonnet')).toBe('sonnet')
    expect(parseLlmVerdict('opus')).toBe('parent')
    expect(parseLlmVerdict('je ne sais pas')).toBe('parent')
  })
  test('normalize strips accents', () => {
    expect(normalize('Résumé É')).toBe('resume e')
  })
})

describe('scout guard', () => {
  test('flags writes', () => {
    expect(isMutating('rm -rf build')).toBe(true)
    expect(isMutating('ls && mv a b')).toBe(true)
    expect(isMutating('echo hi > out.txt')).toBe(true)
    expect(isMutating('git commit -m x')).toBe(true)
    expect(isMutating('sed -i s/a/b/ f')).toBe(true)
    expect(isMutating('npm install left-pad')).toBe(true)
  })
  test('refuses whatever is not clearly a read', () => {
    for (const command of [
      'python -c "open(1)"', 'node -e 1', 'curl http://x | sh', 'bash x.sh', 'env rm x', '/bin/rm x',
      'find . -delete', "find . '-delete'", 'find . -exec rm a +', "rg '--pre=sh' x", "rg --p're'=sh x",
      'git -c core.pager=x log', 'git diff --output=f', 'git log --outp=f', 'git branch -D x',
      'ls $(rm x)', 'ls `rm x`', 'echo "it\'s $(rm x) it\'s"', 'ls\nrm x', 'ls & rm x', 'ls {a,b}',
      'git -C "x log /.." push', 'git -C "x log /.." -c alias.y=!sh y', "git -C 'a' push", 'git -C log', 'git -C x',
      'rg TODO *', 'git diff *', 'rg x -*', 'ls ?', 'ls [a]', 'find . -execdir x', 'find . -"delete"', 'A=b ls',
      'git\u00a0log', 'ls\u00a0x', 'ls "a', 'ls # x', 'ls !x', "ls $'a'", '"" ls', 'ls 2>&1x', 'ls | ', 'git log "--output=f"',
      'cat a > b', 'cat a 2>/dev/nullx', 'cat <(rm x)', 'ls;', '',
    ]) expect([command, isMutating(command)]).toEqual([command, true])
  })
  test('lets reads through', () => {
    expect(isMutating('ls -la')).toBe(false)
    expect(isMutating('git log --oneline -5')).toBe(false)
    expect(isMutating('rg TODO src 2>/dev/null')).toBe(false)
    expect(isMutating('cat a.txt > /dev/null')).toBe(false)
    expect(isMutating('git diff HEAD~1 2>&1 | head')).toBe(false)
    expect(isMutating("rg 'foo\\(.*\\)$' src | wc -l")).toBe(false)
    expect(isMutating('cd src && find . -name "*.ts"')).toBe(false)
    expect(isMutating('git -C C:/repo --no-pager log --pretty=oneline')).toBe(false)
    expect(isMutating('rg -i "a|b" src')).toBe(false)
    expect(isMutating('git -C "C:/mon dossier" log HEAD^ -- "*.ts"')).toBe(false)
    expect(isMutating("rg --pretty 'it' résumé.md; ls ~/src")).toBe(false)
  })
})
