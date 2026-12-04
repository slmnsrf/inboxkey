/**
 * Sender-to-site matching regressions fixed for 1.2.0: token overlap on
 * multi-part public suffixes and the same-owner domain alias table.
 */
import { describe, it, expect } from 'vitest'
import { domainAffinity, isAliasMatch, tokenOverlap } from '../matching/domain-affinity.js'
import { DOMAIN_ALIASES } from '../matching/scoring-config.js'

describe('tokenOverlap', () => {
  it('ignores every label of a multi-part public suffix', () => {
    expect(tokenOverlap('hepsiburada.com.tr', 'amazon.com')).toBe(0)
    expect(tokenOverlap('shop.example.com.au', 'github.com')).toBe(0)
    expect(tokenOverlap('rakuten.co.jp', 'yahoo.co.jp')).toBe(0)
    expect(domainAffinity('hepsiburada.com.tr', 'amazon.com')).toBe(0)
  })

  it('uses only the registrable label of the site', () => {
    expect(tokenOverlap('shop.example.com.au', 'shop.com', 'Your shop order')).toBe(0)
    expect(tokenOverlap('shop.example.com.au', 'example-mail.com')).toBe(1)
    expect(tokenOverlap('hepsiburada.com.tr', 'mail.com', 'Hepsiburada giriş kodu')).toBe(1)
  })

  it('keeps the documented examples working', () => {
    expect(tokenOverlap('github.com', 'noreply.com', 'GitHub Security Alert')).toBe(1)
    expect(tokenOverlap('GitHub.com', 'mail.com', 'your GITHUB notification')).toBe(1)
    expect(tokenOverlap('example.com', 'noreply.example-mail.com', '')).toBe(1)
    expect(tokenOverlap('battlestate.com', 'battlestate-support.com', '')).toBe(1)
    expect(tokenOverlap('google.com', 'facebook.com', 'Hello')).toBe(0)
    expect(tokenOverlap('test.com', 'different.com', 'random subject')).toBe(0)
    expect(domainAffinity('github.com', 'noreply.com', 'GitHub notification')).toBe(0.6)
  })

  it('handles hosts without a public suffix', () => {
    expect(tokenOverlap('localhost', 'localhost-mail.com')).toBe(1)
    expect(tokenOverlap('', 'example.com')).toBe(0)
  })
})

describe('same-owner domain aliases', () => {
  const added: Array<[string, string]> = [
    ['tarkov.com', 'escapefromtarkov.com'],
    ['battlestategames.com', 'escapefromtarkov.com'],
    ['twitter.com', 'x.com'],
    ['facebookmail.com', 'facebook.com'],
    ['steamcommunity.com', 'steampowered.com'],
    ['microsoftonline.com', 'microsoft.com'],
    ['xbox.com', 'microsoft.com'],
    ['chatgpt.com', 'openai.com'],
    ['claude.ai', 'anthropic.com'],
    ['notion.com', 'notion.so'],
  ]

  for (const [alias, canonical] of added) {
    it(`${alias} matches ${canonical} in both directions`, () => {
      expect(DOMAIN_ALIASES[alias]).toBe(canonical)
      expect(isAliasMatch(alias, canonical)).toBe(true)
      expect(isAliasMatch(canonical, alias)).toBe(true)
      expect(domainAffinity(alias, canonical)).toBe(0.9)
      expect(domainAffinity(canonical, alias)).toBe(0.9)
    })
  }

  it('matches two aliases of one owner with each other', () => {
    expect(isAliasMatch('tarkov.com', 'battlestategames.com')).toBe(true)
    expect(isAliasMatch('xbox.com', 'microsoftonline.com')).toBe(true)
  })

  it('leaves out domains that serve pages or files written by their users', () => {
    // forms.office.com hosts forms anyone can author, and discordapp.com
    // serves uploaded attachments. A code mailed by the owner must not
    // become eligible on such a page.
    expect(DOMAIN_ALIASES['office.com']).toBeUndefined()
    expect(DOMAIN_ALIASES['discordapp.com']).toBeUndefined()
    expect(domainAffinity('office.com', 'microsoft.com')).toBeLessThan(0.9)
    expect(domainAffinity('office.com', 'xbox.com')).toBeLessThan(0.9)
    expect(domainAffinity('discordapp.com', 'discord.com')).toBeLessThan(0.9)
  })

  it('does not match aliases across owners', () => {
    expect(isAliasMatch('tarkov.com', 'x.com')).toBe(false)
    expect(isAliasMatch('twitter.com', 'facebook.com')).toBe(false)
    expect(isAliasMatch('chatgpt.com', 'anthropic.com')).toBe(false)
  })

  it('leaves tenant-hosting and public mailbox domains out', () => {
    for (const domain of ['atlassian.net', 'bitbucket.org', 'icloud.com']) {
      expect(DOMAIN_ALIASES[domain]).toBeUndefined()
    }
  })

  it('never maps an alias to another alias', () => {
    for (const canonical of Object.values(DOMAIN_ALIASES)) {
      expect(DOMAIN_ALIASES[canonical]).toBeUndefined()
    }
  })
})
