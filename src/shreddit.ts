// Parses Reddit's own server-rendered pages ("shreddit": <shreddit-post> and
// <shreddit-comment> custom elements whose attributes carry the metadata) into
// webfetch's Reddit text format — the same shape the Redlib parser produces.
// Also solves the trivial JavaScript challenge Reddit puts in front of them.
import { parse, type HTMLElement } from 'node-html-parser'
import { mdText, scorePoints, toRedditUrl } from './redlib.js'

const clean = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * Reddit's JS challenge page: a hidden GET form (with a `solution` input) that a
 * script fills with a function of a token, then submits. Today the function is
 * `e => e + e` (the token doubled). Returns the URL the browser would navigate
 * to, or null when the page isn't that challenge — including when Reddit changes
 * the function, so an unrecognized challenge fails the tier instead of being
 * evaluated.
 */
export function solveChallenge(html: string, pageUrl: string): string | null {
  const form = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/i)?.[0]
  const token = html.match(/await\s*\(\s*async\s+e\s*=>\s*e\s*\+\s*e\s*\)\s*\(\s*"([^"]+)"\s*\)/)
  if (!form || !token || !/name="solution"/.test(form)) return null
  const action = form.match(/\baction="([^"]*)"/)?.[1] ?? ''
  const url = new URL(action.replace(/&amp;/g, '&'), pageUrl)
  for (const input of form.matchAll(/<input\b[^>]*>/gi)) {
    const name = input[0].match(/\bname="([^"]*)"/)?.[1]
    if (name && name !== 'solution') {
      url.searchParams.set(name, input[0].match(/\bvalue="([^"]*)"/)?.[1] ?? '')
    }
  }
  url.searchParams.set('solution', token[1] + token[1])
  return url.toString()
}

/** A comment's own body: its `slot="comment"` div, not one belonging to a nested reply. */
function ownCommentBody(c: HTMLElement): HTMLElement | null {
  return (
    c.querySelectorAll('div[slot="comment"]').find((d) => d.closest('shreddit-comment') === c) ??
    null
  )
}

function permalinkUrl(path: string | undefined): string | null {
  return path ? toRedditUrl(path) : null
}

export function parseShredditPost(html: string): { title: string; content: string } | null {
  const root = parse(html)
  const post = root.querySelector('shreddit-post')
  const title = clean(post?.getAttribute('post-title') ?? '')
  if (!post || !title) return null
  const sub = post.getAttribute('subreddit-prefixed-name') ?? ''
  const author = post.getAttribute('author')
  const header = [sub, author ? `u/${author}` : '', scorePoints(post.getAttribute('score'))]
    .filter(Boolean)
    .join(' · ')
  const lines = [`# ${title}`, header]
  // A link/image/video post's target; a self post's content-href is its own permalink.
  const href = post.getAttribute('content-href') ?? ''
  if (/^https?:\/\//i.test(href) && !/^https?:\/\/(www\.)?reddit\.com\/r\//i.test(href)) {
    lines.push(`Link: ${href}`)
  }
  lines.push('')
  // The post's own rich-text body (`<id>-post-rtjson-content`) — not the
  // text-body slot around it (which also holds a "Read more" button), nor a link
  // post's preview card (which is also marked up as an articleBody).
  const bodyEl = root.getElementById(`${post.getAttribute('id')}-post-rtjson-content`)
  const body = mdText(bodyEl)
  if (body) lines.push(body, '')
  // <shreddit-comment>s nest (replies are children of their parent), so document
  // order is a pre-order walk of the tree and `depth` gives the indentation.
  const comments: string[] = []
  const rendered = root.querySelectorAll('shreddit-comment')
  for (const c of rendered) {
    const pad = '  '.repeat(Number(c.getAttribute('depth')) || 0)
    const who = c.getAttribute('author')
    const meta = [who ? `u/${who}` : '[deleted]', scorePoints(c.getAttribute('score'))]
    comments.push(`${pad}[${meta.filter(Boolean).join(' · ')}]`)
    for (const line of mdText(ownCommentBody(c)).split('\n')) {
      if (line.trim()) comments.push(pad + line)
    }
  }
  if (comments.length > 0) lines.push('## Comments', '', ...comments)
  // Reddit server-renders only the first page of comments; say so, with the
  // post's URL, rather than implying the thread ends here.
  const total = Number(post.getAttribute('comment-count'))
  if (total > rendered.length) {
    const url = permalinkUrl(post.getAttribute('permalink'))
    lines.push('', `(showing ${rendered.length} of ${total} comments${url ? `: ${url}` : ''})`)
  }
  return { title, content: lines.join('\n').trim() }
}

/** The listing entries on a subreddit page (or a "more posts" partial of one). */
export function shredditListingPosts(html: string): string[] {
  const lines: string[] = []
  for (const p of parse(html).querySelectorAll('shreddit-post')) {
    const title = clean(p.getAttribute('post-title') ?? '')
    const url = permalinkUrl(p.getAttribute('permalink'))
    if (!title || !url) continue
    const author = p.getAttribute('author')
    const count = p.getAttribute('comment-count')
    const meta = [
      author ? `u/${author}` : '',
      scorePoints(p.getAttribute('score')),
      count && /^\d+$/.test(count) ? `${count} comments` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    lines.push(`- ${title}${meta ? ` — ${meta}` : ''}`, `  ${url}`)
  }
  return lines
}

/** The "load more posts" partial a subreddit page fetches as you scroll. */
export function shredditMorePostsUrl(html: string): string | null {
  const src = html.match(/<faceplate-partial\b[^>]*\bslot="load-after"[^>]*\bsrc="([^"]+)"/)?.[1]
  return src ? new URL(src.replace(/&amp;/g, '&'), 'https://www.reddit.com').toString() : null
}
