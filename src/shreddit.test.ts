import { describe, it, expect } from 'vitest'
import {
  parseShredditPost,
  shredditListingPosts,
  shredditMorePostsUrl,
  solveChallenge,
} from './shreddit.js'
import { CHALLENGE_PAGE, LISTING_PAGE, POST_PAGE } from './shreddit.fixtures.js'

describe('solveChallenge', () => {
  it('builds the form submission with the doubled token', () => {
    const url = new URL(solveChallenge(CHALLENGE_PAGE, 'https://www.reddit.com/r/t/comments/1/x/')!)
    expect(url.origin + url.pathname).toBe('https://www.reddit.com/r/t/comments/1/x/')
    expect(url.searchParams.get('solution')).toBe('abc123abc123')
    expect(url.searchParams.get('js_challenge')).toBe('1')
    expect(url.searchParams.get('jsc_token')).toBe('tok')
    expect(url.searchParams.get('jsc_orig_r')).toBe('')
  })

  it('returns null for a normal page or an unrecognized challenge function', () => {
    expect(solveChallenge(POST_PAGE, 'https://www.reddit.com/')).toBeNull()
    const changed = CHALLENGE_PAGE.replace(
      'async e=>e+e',
      'async e=>e.split("").reverse().join("")',
    )
    expect(solveChallenge(changed, 'https://www.reddit.com/')).toBeNull()
  })
})

describe('parseShredditPost', () => {
  it('renders the post, its link, body, and nested comments', () => {
    const r = parseShredditPost(POST_PAGE)!
    expect(r.title).toBe('A "post" title')
    expect(r.content).toBe(
      [
        '# A "post" title',
        'r/t · u/op · 42 points',
        'Link: https://example.com/article',
        '',
        'First paragraph with a link (https://example.com/doc).',
        '```',
        '  indented code',
        'line two',
        '```',
        '',
        '## Comments',
        '',
        '[u/alice · 11 points]',
        'Top comment.',
        '  [u/bob · 2 points]',
        '  A reply.',
        '[[deleted] · 1 points]',
        'Orphaned.',
        '',
        '(showing 3 of 9 comments: https://www.reddit.com/r/t/comments/1/x/)',
      ].join('\n'),
    )
  })

  it("doesn't add a Link line for a self post", () => {
    const self = POST_PAGE.replace(
      'content-href="https://example.com/article"',
      'content-href="https://www.reddit.com/r/t/comments/1/x/"',
    )
    expect(parseShredditPost(self)!.content).not.toContain('Link:')
  })

  it('returns null for the logged-out shell or a challenge page', () => {
    expect(parseShredditPost('<html><body><shreddit-app></shreddit-app></body></html>')).toBeNull()
    expect(parseShredditPost(CHALLENGE_PAGE)).toBeNull()
  })
})

describe('shreddit listings', () => {
  it('renders listing entries with reddit.com permalinks', () => {
    expect(shredditListingPosts(LISTING_PAGE)).toEqual([
      '- First — u/a · 5 points · 3 comments',
      '  https://www.reddit.com/r/t/comments/1/first/',
      '- Second — u/b · -1 points · 0 comments',
      '  https://www.reddit.com/r/t/comments/2/second/',
    ])
  })

  it('finds the "more posts" partial', () => {
    expect(shredditMorePostsUrl(LISTING_PAGE)).toBe(
      'https://www.reddit.com/svc/shreddit/community-more-posts/best/?after=dDNfMg%3D%3D&name=t',
    )
    expect(shredditMorePostsUrl(POST_PAGE)).toBeNull()
  })
})
